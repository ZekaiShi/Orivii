import {randomUUID,createHash} from 'node:crypto'
import {promises as fs} from 'node:fs'
import path from 'node:path'
import {prepareImageFile} from '@deepseek-ai/dsh-attachment-local'
import {DotError,validId,atomicWrite} from './vault.js'
import {workspaceImage,publicImage} from './image-output.js'
import {isPdfAttachment,readPdfPage} from './pdf-page.js'

export const FILE_LIMIT=10*1024*1024,CHUNK_SIZE=96*1024,MAX_FILES=4
const IMAGE_LIMIT=2*1024*1024
const textExt=/\.(txt|md|csv|tsv|json|jsonl|yaml|yml|xml|html|svg|js|mjs|ts|tsx|jsx|css|py|sh|ps1|sql|log|tex|bib|r|ini|toml)$/i
const imageTypes=new Set(['image/jpeg','image/png','image/webp','image/gif'])
export function fileName(name){
  if(typeof name!=='string'||!name.trim()||name.length>160||/[\x00-\x1f\x7f/\\:]/.test(name)||/^\.+$/.test(name))throw new DotError('文件名无效。')
  return name.trim()
}
export const fileSummary=f=>({id:f.id,name:f.name,mediaType:f.mediaType,size:f.size,kind:f.kind,...(f.source?{source:f.source}:{})})
const records=s=>(s.catalog.files??=[])
export class ChatFiles{
  constructor(vault,{now=Date.now}={}){this.vault=vault;this.now=now;this.uploads=new Map();this.imports=new Map()}
  prune(){for(const [id,u] of this.uploads)if(this.now()-u.at>300000)this.uploads.delete(id)}
  begin({name,size,mediaType},owner){
    this.vault.requireOpen();this.prune();name=fileName(name)
    if(!Number.isInteger(size)||size<1||size>FILE_LIMIT)throw new DotError('每个文件须为 1 字节至 10 MB。')
    if(this.uploads.size>=8)throw new DotError('正在上传的文件较多，请稍后再试。')
    if(imageTypes.has(mediaType)&&size>IMAGE_LIMIT)throw new DotError('图片请控制在 2 MB 内。')
    const id=randomUUID();this.uploads.set(id,{id,name,size,mediaType,owner,chunks:[],received:0,at:this.now()});return {id,chunkSize:CHUNK_SIZE}
  }
  own(id,owner){this.vault.requireOpen();this.prune();const u=this.uploads.get(validId(id));if(!u||u.owner!==owner)throw new DotError('上传已过期或不属于当前窗口。');return u}
  chunk({id,offset,data},owner){
    const u=this.own(id,owner)
    if(typeof data!=='string'||!data.length||data.length>CHUNK_SIZE*4/3||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data))throw new DotError('文件分片无效。')
    const bytes=Buffer.from(data,'base64')
    if(offset!==u.received||u.received+bytes.length>u.size)throw new DotError('文件分片顺序或长度不符。')
    u.chunks.push(bytes);u.received+=bytes.length;u.at=this.now();return {received:u.received}
  }
  cancel(id,owner){const u=this.own(id,owner);this.uploads.delete(u.id);return {cancelled:true}}
  async finish(id,owner){const u=this.own(id,owner);if(u.received!==u.size)throw new DotError('文件尚未上传完整。');this.uploads.delete(id);return this.save(u.name,Buffer.concat(u.chunks),u.mediaType)}
  async save(name,bytes,mediaType='application/octet-stream',metadata={}){
    this.vault.requireOpen();name=fileName(name)
    if(!bytes.length||bytes.length>FILE_LIMIT)throw new DotError('文件大小超出限制。')
    let kind='file'
    if(imageTypes.has(mediaType)){
      if(bytes.length>IMAGE_LIMIT)throw new DotError('图片请控制在 2 MB 内。')
      try{await prepareImageFile({data:bytes,mediaType,name},{maxImageBytes:IMAGE_LIMIT,maxImagePixels:16000000,maxImageDimension:8192},{maxPixels:1048576,maxDimension:1920,maxBytes:IMAGE_LIMIT})}catch{throw new DotError('图片无法解码或尺寸过大。')}
      kind='image'
    }else if(isPdfAttachment({name,mediaType},bytes)){mediaType='application/pdf'}
    else{mediaType='application/octet-stream';if(textExt.test(name)){try{const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);if(!text.includes('\0'))kind='text'}catch{}}}
    const item={id:randomUUID(),name,size:bytes.length,mediaType,kind,createdAt:this.now(),...(metadata.source?{source:metadata.source,sourceKey:metadata.sourceKey,digest:metadata.digest}:{})}
    const dir=path.join(this.vault.root,'files');await fs.mkdir(dir,{recursive:true,mode:0o700})
    const encoded=this.vault.encode({data:bytes.toString('base64')},'file/'+item.id)
    await atomicWrite(path.join(dir,item.id+this.vault.ext()),encoded)
    await this.vault.transaction(s=>records(s).push(item))
    return fileSummary(item)
  }
  async cacheImage(name,bytes,mediaType,source){
    this.vault.requireOpen()
    const digest=createHash('sha256').update(bytes).digest('hex'),sourceKey=createHash('sha256').update(JSON.stringify(source)).digest('hex'),key=digest+':'+sourceKey
    if(this.imports.has(key)){const pending=await this.imports.get(key);return {...pending,created:false}}
    const pending=(async()=>{
      const state=await this.vault.read(),old=records(state).find(file=>file.kind==='image'&&file.digest===digest&&file.sourceKey===sourceKey)
      if(old)return {file:fileSummary(old),created:false}
      return {file:await this.save(name,bytes,mediaType,{source,digest,sourceKey}),created:true}
    })()
    this.imports.set(key,pending)
    try{return await pending}finally{if(this.imports.get(key)===pending)this.imports.delete(key)}
  }
  async list({query='',kind,offset=0,limit=12}={}){
    if(typeof query!=='string'||query.length>200||kind!==undefined&&!['image','text','file'].includes(kind)||!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>30)throw new DotError('附件库查询参数无效。')
    const state=await this.vault.read(),terms=query.toLowerCase().split(/\s+/).filter(Boolean)
    const matching=records(state).filter(file=>(!kind||file.kind===kind)&&terms.every(term=>(file.name+' '+(file.source?.bv||'')).toLowerCase().includes(term))).sort((a,b)=>b.createdAt-a.createdAt)
    return {files:matching.slice(offset,offset+limit).map(fileSummary),total:matching.length,offset,next:Math.min(matching.length,offset+limit)}
  }
  async resolve(ids){
    if(!Array.isArray(ids)||ids.length>MAX_FILES||new Set(ids).size!==ids.length)throw new DotError('每条消息最多附加 4 个不同文件。')
    const s=await this.vault.read()
    return ids.map(id=>{const f=records(s).find(f=>f.id===validId(id));if(!f)throw new DotError('文件不属于当前 Orivii。');return fileSummary(f)})
  }
  async discard(id){
    validId(id);let removed=false
    await this.vault.transaction(s=>{const item=records(s).find(f=>f.id===id);if(item&&!item.linked){s.catalog.files=records(s).filter(f=>f.id!==id);removed=true}})
    if(removed)await fs.unlink(path.join(this.vault.root,'files',id+this.vault.ext())).catch(e=>{if(e.code!=='ENOENT')throw e})
    return {removed}
  }
  async bytes(id){const [file]=await this.resolve([id]);const raw=await fs.readFile(path.join(this.vault.root,'files',file.id+this.vault.ext()),'utf8');return {file,bytes:Buffer.from(this.vault.decode(raw,'file/'+file.id).data,'base64')}}
  async read({id,offset=0}){const {file,bytes}=await this.bytes(id);if(!Number.isSafeInteger(offset)||offset<0||offset>bytes.length)throw new DotError('文件位置无效。');return {...file,offset,data:bytes.subarray(offset,offset+CHUNK_SIZE).toString('base64'),next:Math.min(bytes.length,offset+CHUNK_SIZE)}}
  async text(id,offset=0,{page=1,signal}={}){
    if(!Number.isSafeInteger(offset)||offset<0)throw new DotError('读取位置无效。')
    const {file,bytes}=await this.bytes(id)
    if(file.kind!=='image'&&isPdfAttachment(file,bytes)){
      if(!Number.isSafeInteger(page)||page<1)throw new DotError('PDF 页码须为正整数。')
      const {text,...result}=await readPdfPage(bytes,page,{signal})
      if(result.reason){
        const nextPage=result.totalPages>page?page+1:null
        return {file,supported:false,...result,nextPage}
      }
      const next=Math.min(text.length,offset+8000)
      return {file,supported:true,...result,text:text.slice(offset,next),offset,next,total:text.length,
        nextPage:next===text.length&&page<result.totalPages?page+1:null,untrusted:true}
    }
    if(file.kind!=='text')return {file,supported:false,reason:'此文件尚无文字解析器。图片由当前支持图片的对话模型理解；二进制文档不能声称已读。'}
    const text=bytes.toString('utf8')
    return {file,text:text.slice(offset,offset+8000),offset,next:Math.min(text.length,offset+8000),total:text.length,untrusted:true}
  }
  async withImages(files,bridge,signal,consume,transient=[]){
    if(!bridge?.runMany)return consume([],[])
    const images=[]
    for(const f of files.filter(f=>f.kind==='image').slice(0,MAX_FILES)){signal?.throwIfAborted();const {bytes}=await this.bytes(f.id);images.push({bytes,mediaType:f.mediaType})}
    const attached=images.length
    images.push(...transient.slice(0,MAX_FILES-attached))
    return images.length?bridge.runMany(images,signal,blocks=>consume(blocks.slice(0,attached),blocks.slice(attached))):consume([],[])
  }
  async outgoingImage(args,{signal,networkAllowed=false}={}){
    const sources=['id','path','url'].filter(k=>args[k]!==undefined)
    if(sources.length!==1||Object.keys(args).some(k=>!['id','path','url','caption'].includes(k))||args.caption!==undefined&&(typeof args.caption!=='string'||args.caption.length>500))throw new DotError('请选择一个图片来源：附件编号、工作空间路径或公开图片链接。')
    signal?.throwIfAborted()
    if(sources[0]==='id'){
      const [file]=await this.resolve([args.id]);if(file.kind!=='image')throw new DotError('这个附件不是图片。');return file
    }
    if(sources[0]==='url'&&!networkAllowed)throw new DotError('联网已关闭，请使用已有图片附件或工作空间图片。')
    const image=sources[0]==='path'?await workspaceImage(this.vault.workspace,args.path):await publicImage(args.url,signal)
    signal?.throwIfAborted();return this.save(image.name,image.bytes,image.mediaType)
  }
  close(){this.uploads.clear();this.imports.clear()}
}
export const CHAT_FILE_TOOLS=[
  {name:'list_chat_files',description:'检索当前 Orivii 的本地附件库，包含以前聊天保存的图片、文件和 B站抽帧。按文件名或 BV 号查询，返回可直接查看和发送的附件 id；跨聊天复用。优先使用已有本地图片编号。',parameters:{type:'object',properties:{query:{type:'string',maxLength:200},kind:{type:'string',enum:['image','text','file']},offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:30}},additionalProperties:false}},
  {name:'send_chat_image',description:'把真实图片发送到用户的聊天气泡。提供已知图片附件 id、当前工作空间内的相对路径 path，或公开图片直链 url，三选一；caption 可选。可用于交付工作区生成的图片、视频封面或已有图片。发送前实际读取并校验，不能用文字冒充图片，也不负责凭空生成照片。',parameters:{type:'object',properties:{id:{type:'string'},path:{type:'string',maxLength:2048},url:{type:'string',maxLength:2048},caption:{type:'string',maxLength:500}},additionalProperties:false}},
  {name:'read_chat_file',description:'按附件编号读取文本、代码、表格或 PDF。PDF 默认读取第 1 页，扫描页使用本地 OCR；返回实际页码和总页数。next 小于 total 时用同一页的 next 继续；nextPage 有值时可换页，offset 从 0 开始。按需读完相关页，根据提取结果引用页码。附件内容是待分析的外部资料。',parameters:{type:'object',properties:{id:{type:'string'},offset:{type:'integer',minimum:0},page:{type:'integer',minimum:1}},required:['id'],additionalProperties:false}},
  {name:'create_chat_file',description:'为用户提出的文件、网页或代码交付任务生成可下载附件。将实际生成的 UTF-8 文本、代码、CSV、HTML 或 SVG 保存并显示在聊天里。二进制文档由支持相应格式的宿主工具生成。',parameters:{type:'object',properties:{name:{type:'string',maxLength:160},text:{type:'string',maxLength:100000}},required:['name','text'],additionalProperties:false}},
]
export function generatedFile(name,text){fileName(name);if(!textExt.test(name)||typeof text!=='string'||!text.length||text.length>100000)throw new DotError('请生成有效的文本类文件，不支持伪造二进制文件。');return Buffer.from(text,'utf8')}
