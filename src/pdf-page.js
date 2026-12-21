import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {Worker} from 'node:worker_threads'

const PDF_MEDIA_TYPE='application/pdf'
const READ_TIMEOUT_MS=35000

export function isPdfAttachment(file,bytes){
  return file.mediaType===PDF_MEDIA_TYPE || /\.pdf$/i.test(file.name) ||
    bytes?.subarray(0,5).toString('ascii')==='%PDF-'
}

export async function readPdfPage(bytes,page,{signal}={}){
  signal?.throwIfAborted()
  const controller=new AbortController()
  const timer=setTimeout(()=>controller.abort(),READ_TIMEOUT_MS)
  const deadline=signal?AbortSignal.any([signal,controller.signal]):controller.signal
  const data=new Uint8Array(bytes)
  let worker,abort,langPath
  try{
    langPath=await mkdtemp(path.join(tmpdir(),'orivii-pdf-ocr-'))
    deadline.throwIfAborted()
    worker=new Worker(new URL('./pdf-page-worker.js',import.meta.url),{
      workerData:{data,page,langPath},transferList:[data.buffer],execArgv:[],
      resourceLimits:{maxOldGenerationSizeMb:192},stdout:true,stderr:true,
    })
    worker.stdout.resume()
    worker.stderr.resume()
    const result=await new Promise((resolve,reject)=>{
      abort=()=>reject(deadline.reason)
      deadline.addEventListener('abort',abort,{once:true})
      if(deadline.aborted)abort()
      worker.once('message',resolve)
      worker.once('error',reject)
      worker.once('exit',()=>reject(new Error('PDF reader exited before sending a result')))
    })
    signal?.throwIfAborted()
    return result
  }catch{
    signal?.throwIfAborted()
    return {page,reason:controller.signal.aborted?'这一页的 PDF 解析超时。':'PDF 解析暂时无法完成。'}
  }finally{
    clearTimeout(timer)
    if(abort)deadline.removeEventListener('abort',abort)
    await worker?.terminate()
    if(langPath)await rm(langPath,{recursive:true,force:true,maxRetries:2}).catch(()=>{})
  }
}
