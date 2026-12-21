import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {promises as fs} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {ChatFiles,CHUNK_SIZE} from '../src/chat-files.js'
import {DotHost} from '../src/host.js'
import {MEMORY_DEFAULTS} from '../src/memory.js'
import {Vault} from '../src/vault.js'

function stream(contents,entries=''){
  return `<< /Length ${Buffer.byteLength(contents)} ${entries} >>\nstream\n${contents}\nendstream`
}

function buildPdf(pageContents){
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /Synthetic /Encoding /Identity-H /DescendantFonts [5 0 R] /ToUnicode 6 0 R >>',
    '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Synthetic /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 1000 >>',
    stream('/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n4 beginbfchar\n<0001> <7533>\n<0002> <62A5>\n<0003> <6750>\n<0004> <6599>\nendbfchar\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend'),
  ]
  const pages=[]
  for(const contents of pageContents){
    const pageObject=objects.length+1
    pages.push(`${pageObject} 0 R`)
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 800 1000] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageObject+1} 0 R >>`,stream(contents))
  }
  objects[1]=`<< /Type /Pages /Kids [${pages.join(' ')}] /Count ${pages.length} >>`
  let pdf='%PDF-1.4\n'
  const offsets=[]
  for(const [i,object] of objects.entries()){
    offsets.push(Buffer.byteLength(pdf))
    pdf+=`${i+1} 0 obj\n${object}\nendobj\n`
  }
  const xref=Buffer.byteLength(pdf)
  pdf+=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n${offsets.map(offset=>`${String(offset).padStart(10,'0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf)
}

const textPage='BT /F1 16 Tf 50 850 Td (Synthetic application notice) Tj ET'
const chinesePage='BT /F2 16 Tf 50 850 Td <0001000200030004> Tj ET'

async function createVault(t){
  const root=await fs.mkdtemp(path.join(tmpdir(),'orivii-pdf-test-'))
  const vault=new Vault(root)
  t.after(async()=>{vault.close();await fs.rm(root,{recursive:true,force:true})})
  await vault.initialize('synthetic-pdf-password',MEMORY_DEFAULTS)
  return vault
}

test('uploaded and legacy PDFs yield page-labelled text and retain the original download bytes',async t=>{
  const vault=await createVault(t)
  const files=new ChatFiles(vault)
  const bytes=buildPdf([textPage,chinesePage])
  const owner='pdf-fixture',upload=files.begin({name:'notice.PDF',size:bytes.length,mediaType:'application/pdf'},owner)
  for(let offset=0;offset<bytes.length;offset+=CHUNK_SIZE){
    files.chunk({id:upload.id,offset,data:bytes.subarray(offset,offset+CHUNK_SIZE).toString('base64')},owner)
  }
  const file=await files.finish(upload.id,owner)
  assert.equal(file.mediaType,'application/pdf')
  assert.deepEqual(Buffer.from((await files.read({id:file.id})).data,'base64'),bytes)
  const first=await files.text(file.id)
  assert.equal(first.supported,true)
  assert.equal(first.page,1)
  assert.equal(first.totalPages,2)
  assert.equal(first.nextPage,2)
  assert.equal(first.source,'pdf-text')
  assert.equal(first.untrusted,true)
  assert.match(first.text,/Synthetic application notice/)
  assert.doesNotMatch(first.text,/申报材料/)

  await vault.transaction(state=>{state.catalog.files.find(record=>record.id===file.id).mediaType='application/octet-stream'})
  const legacyFiles=new ChatFiles(vault)
  const second=await legacyFiles.text(file.id,0,{page:first.nextPage})
  assert.equal(second.supported,true)
  assert.equal(second.page,2)
  assert.equal(second.nextPage,null)
  assert.equal(second.source,'pdf-text')
  assert.match(second.text,/申报材料/)
  assert.doesNotMatch(second.text,/Synthetic application notice/)
})

test('a long PDF page can be resumed without skipping its remaining text',async t=>{
  const vault=await createVault(t)
  const files=new ChatFiles(vault)
  const body='BT /F1 8 Tf 9 TL 40 940 Td\n'+Array.from({length:85},(_,i)=>`(Synthetic row ${i.toString().padStart(2,'0')} ${'abcdefghi '.repeat(10)}) Tj T*`).join('\n')+'\nET'
  const file=await files.save('long.pdf',buildPdf([body,textPage]),'application/pdf')
  const first=await files.text(file.id)
  assert.equal(first.supported,true)
  assert.ok(first.next>first.offset && first.next<first.total)
  assert.equal(first.nextPage,null)
  const remaining=await files.text(file.id,first.next,{page:1})
  assert.equal(remaining.offset,first.next)
  assert.equal(remaining.next,remaining.total)
  assert.equal(remaining.nextPage,2)
  assert.match(remaining.text,/Synthetic row 84/)
})

test('malformed PDFs and other binary files do not return purported text',async t=>{
  const vault=await createVault(t)
  const files=new ChatFiles(vault)
  const broken=await files.save('broken.pdf',Buffer.from('%PDF-1.4\nthis is not a document\n%%EOF\n'),'application/pdf')
  const failure=await files.text(broken.id)
  assert.equal(failure.supported,false)
  assert.ok(failure.reason)
  assert.ok(!failure.text)

  const binary=await files.save('raw.bin',Buffer.from([0,1,2]))
  assert.equal((await files.text(binary.id)).supported,false)
})

test('the built-in offline OCR recognizes text embedded only in a raster PDF',async t=>{
  const vault=await createVault(t)
  const files=new ChatFiles(vault)
  // Synthetic 2000×650 monochrome scan rendered with WenQuanYi Zen Hei and DejaVu Sans.
  // The page draws a single image, with neither a font resource in use nor a text operator.
  const bytes=await fs.readFile(new URL('./fixtures/pdf-ocr-notice.pdf',import.meta.url))
  const file=await files.save('offline-scan.pdf',bytes,'application/pdf')
  const result=await files.text(file.id)
  assert.equal(result.supported,true,result.reason)
  assert.equal(result.page,1)
  assert.equal(result.totalPages,1)
  assert.equal(result.source,'pdf-ocr')
  assert.match(result.text.replace(/\s/g,''),/申报材料/)
  assert.match(result.text,/2027-06-30/)
})

test('the chat model can request page two through the normal attachment tool',async t=>{
  const root=await fs.mkdtemp(path.join(tmpdir(),'orivii-pdf-chat-test-'))
  let fileId,receivedPage=false
  let turn=0
  const services={
    extension:{createExtension:()=>null},
    defaultModel:{currentSelection:()=>({provider:'fixture',model:'fixture'})},
    llm:{async prepareCall(config){
      return {config,context:{contextWindow:128000},async *stream(options){
        let block
        if(options.purpose)block={type:'text',text:'{}'}
        else if(turn++===0){
          const reader=options.tools.find(tool=>tool.name==='read_chat_file')
          assert.equal(reader.parameters.properties.page.minimum,1)
          block={type:'tool-call',id:'read-page',name:'read_chat_file',arguments:JSON.stringify({id:fileId,page:2})}
        }else{
          assert.match(JSON.stringify(options.messages),/申报材料/)
          receivedPage=true
          block={type:'text',text:'第 2 页写着申报材料。'}
        }
        yield {type:'block-end',index:0,block}
        yield {type:'finish',reason:{kind:'stop'}}
      }}
    }},
  }
  const host=new DotHost(services,{pointer:path.join(root,'pointer.json')})
  t.after(async()=>{await host.dispose();await fs.rm(root,{recursive:true,force:true})})
  const setup=await host.command({action:'setup',workspace:root,plaintext:true,plaintextAcknowledgement:'明文没有密码保护'})
  assert.equal(setup.ok,true,JSON.stringify(setup))
  const command=async(action,data={})=>{
    const response=await host.command({action,token:setup.value.token,...data})
    assert.equal(response.ok,true,JSON.stringify(response))
    return response.value
  }
  const file=await host.engine.files.save('chat-notice.pdf',buildPdf([textPage,chinesePage]),'application/pdf')
  fileId=file.id
  const chat=await command('createChat')
  const job=await command('send',{chatId:chat.id,requestId:randomUUID(),text:'请读附件第 2 页。',attachments:[file.id]})
  await host.engine.jobs.get(job.id)?.promise
  const snapshot=await command('snapshot',{chatId:chat.id})
  assert.equal(snapshot.jobs.at(-1).status,'done')
  assert.equal(receivedPage,true)
  assert.ok(snapshot.messages.some(message=>message.role==='assistant'&&message.text.includes('申报材料')))
})
