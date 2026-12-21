import {createRequire} from 'node:module'
import {copyFile} from 'node:fs/promises'
import path from 'node:path'
import {parentPort,workerData} from 'node:worker_threads'

const require=createRequire(import.meta.url)
const MAX_RENDER_PIXELS=4000000
const MAX_RENDER_DIMENSION=2600

async function recognize(png,langPath){
  const {createWorker}=await import('tesseract.js')
  const languages=['chi_sim','eng']
  await Promise.all(languages.map(code=>copyFile(
    require.resolve(`@tesseract.js-data/${code}/4.0.0_best_int/${code}.traineddata.gz`),
    path.join(langPath,`${code}.traineddata.gz`),
  )))
  const worker=await createWorker(languages,1,{langPath,cacheMethod:'none'})
  try{
    const {data}=await worker.recognize(png)
    return data.text.trim()
  }finally{await worker.terminate()}
}

async function renderScan(document,page){
  const original=page.getViewport({scale:1})
  const scale=Math.min(3,Math.sqrt(MAX_RENDER_PIXELS/(original.width*original.height)),
    MAX_RENDER_DIMENSION/Math.max(original.width,original.height))
  const viewport=page.getViewport({scale})
  const factory=document.canvasFactory
  const surface=factory.create(Math.ceil(viewport.width),Math.ceil(viewport.height))
  try{
    await page.render({canvas:surface.canvas,canvasContext:surface.context,viewport,background:'#fff'}).promise
    return surface.canvas.toBuffer('image/png')
  }finally{factory.destroy(surface)}
}

async function readPage({data,page:number,langPath}){
  const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs')
  const root=path.dirname(require.resolve('pdfjs-dist/package.json'))
  const asset=directory=>path.join(root,directory).split(path.sep).join('/')+'/'
  const loading=getDocument({data,cMapUrl:asset('cmaps'),cMapPacked:true,
    standardFontDataUrl:asset('standard_fonts'),wasmUrl:asset('wasm'),iccUrl:asset('iccs'),
    useWorkerFetch:false,isEvalSupported:false,enableXfa:false,maxImageSize:16000000})
  let totalPages
  try{
    const document=await loading.promise
    totalPages=document.numPages
    if(number>totalPages)return {page:number,totalPages,reason:`此 PDF 共 ${totalPages} 页。请指定有效页码。`}
    const page=await document.getPage(number)
    const metadata={page:number,totalPages}
    const content=await page.getTextContent()
    const text=content.items.map(item=>(item.str||'')+(item.hasEOL?'\n':'')).join('').trim()
    if(text)return {...metadata,source:'pdf-text',text}
    try{
      const png=await renderScan(document,page)
      const recognized=await recognize(png,langPath)
      return recognized?{...metadata,source:'pdf-ocr',text:recognized}:{...metadata,reason:'该页没有可识别的文字。'}
    }catch{return {...metadata,reason:'这页没有文字层，且扫描文字识别未能完成。'}}
  }catch(error){
    return {page:number,...(totalPages?{totalPages}:{}),reason:error?.name==='PasswordException'
      ?'这份 PDF 需要密码，请上传已解密的副本。'
      :totalPages?'无法解析 PDF 这一页的内容。':'无法打开 PDF，文件可能不完整或格式不正确。'}
  }finally{await loading.destroy()}
}

parentPort.postMessage(await readPage(workerData))
