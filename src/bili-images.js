import fs from 'node:fs/promises'
import path from 'node:path'
import {homedir} from 'node:os'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {DotError} from './vault.js'
import {LocalPlaybackTranscriber} from './playback-audio.js'

const run=promisify(execFile)
const imageLimit=2*1024*1024
const clipFrame=(time,from,to)=>Number.isFinite(time)&&(from===to?Math.abs(time-from)<=.15:time>=from&&time<=to)
const longNumber=value=>String(Math.round(value*1000)/1000)
const videoUrl=({bv,p},time)=>`https://www.bilibili.com/video/${bv}/?p=${p}&t=${longNumber(time)}`

export async function cachedBiliImages(files,args,signal){
  signal?.throwIfAborted()
  const {files:rows}=await files.list({query:args.bv,kind:'image',limit:30}),groups=new Map(),page=args.p??1,mode=args.mode||(args.step!==undefined||args.indices?'frames':'preview')
  if(args.times){
    const wanted=args.times.map(time=>rows.find(({source})=>source?.kind==='bilibili-frame'&&source.bv===args.bv&&source.p===page&&
      source.requestedTime===time&&(source.timeAccuracy==='source-frame'||!args.requireSourceFrame&&source.timeAccuracy==='requested-frame')&&clipFrame(source.time,args.from,args.to)))
    if(wanted.some(file=>!file))return null
    const images=wanted.map(file=>({...file,time:file.source.time,timeAccuracy:file.source.timeAccuracy,sourceUrl:videoUrl({bv:args.bv,p:page},file.source.time)}))
    signal?.throwIfAborted()
    return {images,frameCount:images.length,cached:true,frameStatus:'ready',source:'local-library'}
  }
  for(const file of rows){
    const source=file.source
    if(source?.kind!=='bilibili-frame'||source.bv!==args.bv||source.p!==page||source.requestedTime!==undefined)continue
    if(mode==='frames'&&(!source.variant?.startsWith(args.bv+'-p'+page+'-')||source.variant.endsWith('-shots')||source.timeAccuracy==='preview-estimate'))continue
    if(args.step!==undefined&&source.variant!==args.bv+'-p'+page+'-'+args.step+'s')continue
    if(!groups.has(source.variant))groups.set(source.variant,[])
    groups.get(source.variant).push(file)
  }
  for(const group of groups.values()){
    group.sort((a,b)=>a.source.index-b.source.index)
    const wanted=args.indices||Array.from({length:Math.min(4,group.length)},(_,i)=>group.length<=4?group[i].source.index:group[Math.round(i*(group.length-1)/3)].source.index)
    if(!wanted.every(index=>group.some(file=>file.source.index===index)))continue
    const images=[...new Set(wanted)].map(index=>{const file=group.find(file=>file.source.index===index),source=file.source;return {...file,index,sourceUrl:'https://www.bilibili.com/video/'+args.bv+'/?p='+page,...(source.time!==undefined?{time:source.time,timeAccuracy:source.timeAccuracy}:{})}})
    signal?.throwIfAborted();return {images,frameCount:group.length,frameCountScope:'saved-selection',cached:true,source:'local-library'}
  }
  return null
}

const frameName=(bv,name)=>new RegExp('^'+bv+'-\\d+\\.jpg$').test(name)||/^f_\d+m\d+s\.jpg$/.test(name)

async function plainFile(filename,limit=Infinity){
  const stat=await fs.lstat(filename)
  return stat.isFile()&&stat.size<=limit&&await fs.realpath(filename)===filename
}
async function readJson(filename,limit=300000){
  if(!await plainFile(filename,limit))return null
  return JSON.parse(await fs.readFile(filename,'utf8'))
}
async function cacheLocations(){
  const base=path.resolve(process.env.DSH_HOME||path.join(homedir(),'.dsh'),'bili-watch')
  const deps=path.resolve(process.env.BILI_WATCH_DEPS||path.join(base,'deps'))
  const config=await readJson(path.join(deps,'deps-config.json')).catch(()=>null)
  const override=process.env.BILI_WATCH_CACHE||config?.cache
  const roots=[...new Set([...(typeof override==='string'&&path.isAbsolute(override)?[override,path.join(override,'bili-watch-cache')]:[]),path.join(base,'cache')])]
  const owned=[]
  for(const root of roots){
    const clean=await fs.realpath(root).catch(()=>null)
    if(clean&&await plainFile(path.join(clean,'.bili-watch-root'),4096).catch(()=>false))owned.push(clean)
  }
  const command=process.platform==='win32'?'ffmpeg.exe':'ffmpeg'
  const candidates=[process.env.BILI_WATCH_FFMPEG,config?.ffmpeg,path.join(deps,command)]
  let ffmpeg=command
  for(const candidate of candidates){
    if(typeof candidate==='string'&&path.isAbsolute(candidate)&&await fs.stat(candidate).then(s=>s.isFile(),()=>false)){ffmpeg=candidate;break}
  }
  return {roots:owned,ffmpeg}
}
export async function readBiliSubtitleData(text,bv){
  const reference=/^（全文 \d+ 字，超限，JSON 已整体落盘；[^\r\n]+?已存：([^\r\n]+)）\s*$/u.exec(text)?.[1]
  if(!reference)return JSON.parse(text)
  if(!path.isAbsolute(reference)||!/^sub\.[a-z0-9]+\.tool\.txt$/i.test(path.basename(reference)))return null
  const directory=path.dirname(reference),name=path.basename(directory),{roots}=await cacheLocations()
  if(!(name===bv||name.startsWith(bv+'_'))||!roots.includes(path.dirname(directory))||await fs.realpath(directory)!==directory)return null
  return readJson(reference,4*1024*1024)
}
async function matchingManifest(dir,{bv,p},roots){
  const frames=path.dirname(dir)
  if(!roots.includes(path.dirname(frames))||path.basename(frames)!=='frames'||!path.basename(dir).startsWith(`${bv}-p${p}-`)||await fs.realpath(dir)!==dir)return null
  const manifest=await readJson(path.join(dir,'manifest.json'))
  if(manifest?.ok!==true||manifest.bv!==bv||Number(manifest.p??1)!==p)return null
  return manifest
}
async function findCachedVideo(request,roots,signal){
  for(const root of roots){
    const frames=path.join(root,'frames')
    if(await fs.realpath(frames).catch(()=>null)!==frames)continue
    const entries=await fs.readdir(frames,{withFileTypes:true}).catch(()=>[])
    for(const entry of entries){
      signal?.throwIfAborted()
      if(!entry.isDirectory()||!entry.name.startsWith(`${request.bv}-p${request.p}-`))continue
      const dir=path.join(frames,entry.name),video=path.join(dir,request.bv+'.mp4')
      if(await matchingManifest(dir,request,roots).catch(()=>null)&&await plainFile(video).catch(()=>false))return video
    }
  }
  return null
}
async function saveSegmentImage(files,request,bytes,time,requestedTime,timeAccuracy){
  const {bv,p}=request
  const source={kind:'bilibili-frame',bv,p,variant:`${bv}-p${p}-segment`,index:1,time,requestedTime,timeAccuracy}
  const {file}=await files.cacheImage(`${bv}-p${p}-${longNumber(time)}s.jpg`,bytes,'image/jpeg',source)
  return {...file,time,requestedTime,timeAccuracy,sourceUrl:videoUrl(request,time)}
}
const ffmpegInput=video=>['-nostdin','-hide_banner','-threads','1','-f','mov','-protocol_whitelist','file,pipe','-i',video]
const segmentWorkers=new WeakMap()
const bytesPerSecond=16000*2

// One decoder per unlocked owner. Serialize overlapping requests and only reuse
// the language detector when two requests address the same video and part.
export function stopSegmentTranscription(files){
  const state=segmentWorkers.get(files)
  segmentWorkers.set(files,null)
  if(!state)return
  clearTimeout(state.timer)
  state.life.abort()
  state.worker?.stop()
}

async function segmentAudio(files,video,ffmpeg,{from,to},options){
  let state=segmentWorkers.get(files)
  if(state===null)throw new DOMException('Stopped','AbortError')
  if(!state){
    state={life:new AbortController(),tail:Promise.resolve()}
    segmentWorkers.set(files,state)
  }
  clearTimeout(state.timer)
  const signal=AbortSignal.any([options.signal,state.life.signal])
  const task=state.tail.then(async()=>{
    signal.throwIfAborted()
    const cues=[]
    try{
      // A minute of mono s16le is 1.92 MB. Seek and decode once, then slice
      // the same sample timeline in memory to avoid gaps between ASR windows.
      const {stdout}=await run(ffmpeg,['-loglevel','error','-ss',String(from),...ffmpegInput(video),
        '-t',String(to-from),'-vn','-ac','1','-ar','16000','-f','s16le','pipe:1'],{...options,signal})
      const length=Math.min(stdout.length,Math.floor((to-from)*16000)*2)
      for(let offset=0;offset<length;offset+=12*bytesPerSecond){
        signal.throwIfAborted()
        const chunk=stdout.subarray(offset,Math.min(length,offset+12*bytesPerSecond))
        if(chunk.length<.08*bytesPerSecond||!chunk.some(sample=>sample!==0))continue
        if(state.video!==video||!state.worker){
          state.worker?.stop()
          state.worker=new LocalPlaybackTranscriber()
          state.video=video
        }
        const start=from+offset/bytesPerSecond,stop=Math.min(to,start+chunk.length/bytesPerSecond)
        for(const cue of await state.worker.transcribe(chunk,{signal})){
          const text=typeof cue.text==='string'?cue.text.trim().slice(0,600):''
          if(!text||!Number.isFinite(cue.start)||!Number.isFinite(cue.end)||cue.start<0)continue
          const cueFrom=start+cue.start,cueTo=Math.min(stop,start+cue.end)
          if(cueTo>cueFrom)cues.push({from:cueFrom,to:cueTo,text,source:'asr'})
        }
      }
      return {cues}
    }catch{
      state.worker?.stop()
      state.worker=null
      signal.throwIfAborted()
      return {cues,subtitleStatus:cues.length?'local-asr-partial':'unavailable'}
    }
  })
  const tail=state.tail=task.then(()=>{},()=>{})
  try{return await task}
  finally{
    if(tail===state.tail&&!state.life.signal.aborted){
      state.timer=setTimeout(()=>{
        state.worker?.stop()
        segmentWorkers.delete(files)
      },60000)
      state.timer.unref()
    }
  }
}

function segmentFrames(captured,times,source,transient){
  const frameStatus=captured.length===times.length?'ready':captured.length?'partial':'unavailable'
  const media=transient?{frames:captured.map(({bytes})=>({bytes,mediaType:'image/jpeg'})),frameTimes:captured.map(({time})=>time)}:{images:captured}
  return {...media,frameCount:captured.length,frameStatus,source}
}
async function extractCachedMedia(files,video,ffmpeg,request,segment,signal,{audioOnly,transient}){
  const {from,to,times}=segment
  const options={encoding:'buffer',maxBuffer:imageLimit,timeout:15000,windowsHide:true,signal}
  if(audioOnly)return segmentAudio(files,video,ffmpeg,segment,options)
  async function decode(requestedTime){
    signal.throwIfAborted()
    try{
      const {stdout,stderr}=await run(ffmpeg,['-loglevel','info','-copyts','-start_at_zero','-ss',longNumber(requestedTime),
        ...ffmpegInput(video),'-an','-sn','-dn','-filter_threads','1','-vf','scale=1024:576:force_original_aspect_ratio=decrease,showinfo',
        '-frames:v','1','-c:v','mjpeg','-f','image2pipe','pipe:1'],options)
      const time=Number(/\bn:\s*0\s+pts:\s*\S+\s+pts_time:(-?\d+(?:\.\d+)?)/.exec(stderr.toString())?.[1])
      if(stdout.length&&clipFrame(time,from,to)&&Math.abs(time-requestedTime)<=.15)return {bytes:stdout,time,requestedTime}
    }catch{signal.throwIfAborted()}
  }
  // Limit parallel decoding to two single-thread seeks. Save in media order;
  // cache writes share the same encrypted file index.
  const images=[]
  for(let i=0;i<times.length;i+=2){
    for(const frame of await Promise.all(times.slice(i,i+2).map(decode))){
      signal.throwIfAborted()
      if(!frame||images.some(image=>image.time===frame.time))continue
      const {bytes,time,requestedTime}=frame
      images.push(transient?{bytes,time}:await saveSegmentImage(files,request,bytes,time,requestedTime,'source-frame'))
    }
  }
  return segmentFrames(images,times,'cached-video',transient)
}
async function importSegmentImages(files,result,request,segment,signal,{audioOnly,transient}){
  const {roots,ffmpeg}=await cacheLocations()
  if(!result){
    const video=await findCachedVideo(request,roots,signal)
    if(!video)return {images:[],frameCount:0,frameStatus:'cache-missing'}
    return extractCachedMedia(files,video,ffmpeg,request,segment,signal,{audioOnly,transient})
  }
  const text=result.value?.text||result.content?.filter(block=>block.type==='text').map(block=>block.text).join('\n')||''
  let data;try{data=JSON.parse(text)}catch{}
  const directory=data?.dir||data?.frames?.dir||text.match(/^目录:\s*(.+)$/m)?.[1]?.trim()
  const dir=typeof directory==='string'&&path.isAbsolute(directory)?await fs.realpath(directory).catch(()=>null):null
  const manifest=dir?await matchingManifest(dir,request,roots).catch(()=>null):null
  const images=[]
  if(manifest?.source!=='videoshot'&&Array.isArray(manifest?.times)&&Array.isArray(manifest?.files)){
    for(const time of segment.times){
      if(!Number.isInteger(time)||!clipFrame(time,segment.from,segment.to)||!manifest.times.includes(time))continue
      const name=`f_${Math.floor(time/60)}m${String(time%60).padStart(2,'0')}s.jpg`,filename=path.join(dir,name)
      if(!manifest.files.includes(name)||!await plainFile(filename,imageLimit).catch(()=>false))continue
      signal.throwIfAborted()
      const bytes=await fs.readFile(filename)
      images.push(transient?{bytes,time}:await saveSegmentImage(files,request,bytes,time,time,'requested-frame'))
    }
  }
  return segmentFrames(images,segment.times,'plugin-at',transient)
}

export async function importBiliImages(files,result,args,signal,{indices,segment,audioOnly=false,transient=false}={}){
  const bv=String(args.bv||args.bvid||'').match(/BV[\da-zA-Z]{10}/)?.[0],page=args.p??1,images=[]
  if(!bv||!Number.isInteger(page)||page<1)return {images,frameCount:0}
  if(segment)return importSegmentImages(files,result,{bv,p:page},segment,signal??new AbortController().signal,{audioOnly,transient})
  for(const block of (result.content||[]).slice(0,8)){
    if(block.type!=='image'||typeof block.data!=='string'||block.data.length>2800000||!['image/jpeg','image/png','image/webp'].includes(block.mimeType||block.mediaType))continue
    signal?.throwIfAborted();const mediaType=block.mimeType||block.mediaType,extension=mediaType.split('/')[1],{file}=await files.cacheImage(bv+'-frame-'+(images.length+1)+'.'+extension,Buffer.from(block.data,'base64'),mediaType,{kind:'bilibili-frame',bv,p:page,index:images.length+1,variant:'tool-image'})
    images.push({...file,sourceUrl:'https://www.bilibili.com/video/'+bv+'/?p='+page,index:images.length+1})
    if(images.length===4)return {images,frameCount:images.length}
  }
  const text=result.value?.text||result.content?.filter(block=>block.type==='text').map(block=>block.text).join('\n')||''
  let data;try{data=JSON.parse(text)}catch{data={}}
  if(images.length)return {images,frameCount:images.length}
  const directory=data.dir||data.frames?.dir||text.match(/^(?:抽帧)?目录:\s*(.+?)(?:（复用）)?$/m)?.[1]?.trim()||text.match(/^5 帧（[^\r\n]*）:\s*(.+)$/m)?.[1]?.trim()
  if(!directory)return {images,frameCount:images.length}
  const dir=await fs.realpath(directory),frames=path.dirname(dir),cache=path.dirname(frames)
  if(path.basename(frames)!=='frames'||!path.basename(dir).startsWith(bv+'-p'+page+'-'))throw new DotError('抽帧目录与当前视频不匹配。','bili_images')
  const marker=path.join(cache,'.bili-watch-root'),manifestPath=path.join(dir,'manifest.json')
  const markerStat=await fs.lstat(marker),manifestStat=await fs.lstat(manifestPath)
  if(markerStat.isSymbolicLink()||!markerStat.isFile()||!manifestStat.isFile()||manifestStat.size>300000||await fs.realpath(manifestPath)!==manifestPath)throw new DotError('抽帧缓存缺少有效归属信息。','bili_images')
  const manifest=JSON.parse(await fs.readFile(manifestPath,'utf8'))
  if(manifest.bv!==bv||Number(manifest.p??1)!==page)throw new DotError('抽帧来源校验未通过。','bili_images')
  const names=(Array.isArray(manifest.files)?manifest.files:await fs.readdir(dir)).filter(name=>typeof name==='string'&&path.basename(name)===name&&frameName(bv,name)).sort((a,b)=>a.localeCompare(b,undefined,{numeric:true})).slice(0,500)
  const wanted=indices||Array.from({length:Math.min(4,names.length)},(_,i)=>names.length<=4?i+1:Math.round(i*(names.length-1)/3)+1)
  if(!Array.isArray(wanted)||wanted.length>4||wanted.some(index=>!Number.isInteger(index)||index<1||index>names.length))throw new DotError('请选择现有的抽帧序号，每次最多四张。','bili_images')
  for(const index of new Set(wanted)){
    signal?.throwIfAborted();const filename=names[index-1],candidate=await fs.realpath(path.join(dir,filename))
    if(path.dirname(candidate)!==dir)throw new DotError('抽帧文件超出了对应视频目录。','bili_images')
    const stat=await fs.stat(candidate);if(!stat.isFile()||stat.size>2*1024*1024)continue
    const namedTime=filename.match(/^f_(\d+)m(\d+)s\.jpg$/),time=namedTime?Number(namedTime[1])*60+Number(namedTime[2]):Array.isArray(manifest.times)&&Number.isFinite(manifest.times[index-1])?manifest.times[index-1]:null
    const source={kind:'bilibili-frame',bv,p:page,index,variant:path.basename(dir),...(time!==null?{time,timeAccuracy:manifest.source==='videoshot'?'preview-estimate':'requested-frame'}:{})}
    const {file}=await files.cacheImage(bv+'-frame-'+index+'.jpg',await fs.readFile(candidate),'image/jpeg',source)
    images.push({...file,sourceUrl:'https://www.bilibili.com/video/'+bv+'/?p='+page,index,...(time!==null?{time,timeAccuracy:manifest.source==='videoshot'?'preview-estimate':'requested-frame'}:{})})
  }
  return {images,frameCount:names.length}
}
