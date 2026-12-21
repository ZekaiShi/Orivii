import {randomUUID} from 'node:crypto'
import {constants,promises as fs} from 'node:fs'
import path from 'node:path'

const TRANSPORT_LIMIT=90_000
const SCREENSHOT_LIMIT=2*1024*1024
const FRAME_ALLOWANCE=.15
const VISIBLE_VIDEO_SELECTOR=/^html(?: > [a-z][a-z0-9-]*:nth-child\([1-9]\d*\))* > video:nth-child\([1-9]\d*\)$/

// Runs as a fixed expression in the existing, separately scoped companion page.
function captureInPage(request){
  const key=Symbol.for('orivii.playback.frames.'+request.id)
  let state=globalThis[key]
  const dispose=()=>{state?.dispose();delete globalThis[key]}
  if(location.origin!==request.origin)return {status:'unavailable'}
  if(request.stop){dispose();return {status:'stopped'}}
  if(location.href!==request.url){dispose();return {status:'waiting'}}
  const visible=element=>{
    const box=element.getBoundingClientRect()
    return box.width>0&&box.height>0&&box.bottom>0&&box.top<innerHeight
  }
  const video=[...document.querySelectorAll('video')].find(visible)
  const source=video?.currentSrc
  if(!video||!source||source.split('?')[0].slice(0,400)!==request.source){dispose();return {status:'waiting'}}
  if(video.mediaKeys){dispose();return {status:'unavailable'}}
  // An older host request can arrive after the post-seek request.
  if(state?.epoch>request.epoch)return {status:'waiting'}
  if(state&&(state.video!==video||state.source!==source||state.url!==request.url||state.stopped)){
    dispose();state=null
  }
  if(!state){
    const surface=()=>document.createElement('canvas')
    const fingerprint=surface();fingerprint.width=16;fingerprint.height=9
    const fingerprintContext=fingerprint.getContext('2d',{willReadFrequently:true})
    const samples=[]
    let callback=null,lease,stopped=false,lastPresented=0,lastSample=-Infinity,seek=0,blocked=false,protectedMedia=false
    const frameEvents=typeof video.requestVideoFrameCallback==='function'
    const reset=()=>{samples.length=0;lastSample=-Infinity;lastPresented=0;seek++}
    const capture=(position,force=false)=>{
      if(stopped||blocked||protectedMedia||video.mediaKeys||video.seeking||video.readyState<2||!visible(video)||!Number.isFinite(position)||position<0||!video.videoWidth||!video.videoHeight)return
      if(!force&&position<=lastSample)return
      const canvas=samples.length===16?samples.shift().canvas:surface()
      const scale=Math.min(1,480/video.videoWidth,270/video.videoHeight)
      const width=Math.max(1,Math.round(video.videoWidth*scale)),height=Math.max(1,Math.round(video.videoHeight*scale))
      if(canvas.width!==width)canvas.width=width
      if(canvas.height!==height)canvas.height=height
      try{
        canvas.getContext('2d').drawImage(video,0,0,canvas.width,canvas.height)
        fingerprintContext.drawImage(canvas,0,0,16,9)
        // Small luminance/color signature avoids shipping several equivalent still frames.
        const pixels=fingerprintContext.getImageData(0,0,16,9).data
        let signature=0x811c9dc5
        for(let i=0;i<pixels.length;i+=4){
          const rgb=(pixels[i]>>3)<<10|(pixels[i+1]>>3)<<5|(pixels[i+2]>>3)
          signature=Math.imul(signature^rgb,0x01000193)
        }
        lastSample=position
        samples.push({canvas,position,signature,pixels,capturedAt:Date.now()})
      }catch{
        blocked=true;samples.length=0
      }
    }
    const cancel=()=>{
      if(callback===null)return
      if(frameEvents)video.cancelVideoFrameCallback?.(callback);else cancelAnimationFrame(callback)
      callback=null
    }
    const schedule=()=>{
      if(callback===null&&!video.paused&&!blocked&&!protectedMedia)callback=frameEvents?video.requestVideoFrameCallback(tick):requestAnimationFrame(tick)
    }
    const tick=(_now,metadata)=>{
      callback=null
      if(stopped)return
      if(location.href!==request.url||!video.isConnected||video.currentSrc!==source){state.dispose();return}
      const presented=metadata?.presentedFrames??video.getVideoPlaybackQuality?.().totalVideoFrames
      const position=metadata?.mediaTime??video.currentTime
      if((presented>0&&presented-lastPresented>=3)||(!presented&&position-lastSample>=.125)){
        lastPresented=presented||0
        capture(position)
      }
      schedule()
    }
    const still=()=>capture(video.currentTime,true)
    const pause=()=>{cancel();still()}
    const protect=()=>{protectedMedia=true;cancel();reset()}
    const bind=[['seeking',reset],['emptied',reset],['seeked',still],['loadeddata',still],['play',schedule],['pause',pause],['encrypted',protect]]
    state={video,source,url:request.url,epoch:request.epoch,binding:request.probe,samples,
      get blocked(){return blocked},get seek(){return seek},get protectedMedia(){return protectedMedia},get stopped(){return stopped},
      advance(epoch){this.epoch=epoch;reset();still()},
      ping(){clearTimeout(lease);lease=setTimeout(()=>{state.dispose();if(globalThis[key]===state)delete globalThis[key]},5000)},
      dispose(){
        if(stopped)return
        stopped=true;clearTimeout(lease)
        cancel()
        for(const [name,handler] of bind)video.removeEventListener(name,handler)
        samples.length=0
      }}
    Object.defineProperty(globalThis,key,{configurable:true,value:state})
    for(const [name,handler] of bind)video.addEventListener(name,handler)
    still()
    schedule()
  }
  if(state.epoch<request.epoch)state.advance(request.epoch)
  state.ping()
  if(video.mediaKeys||state.protectedMedia)return {status:'unavailable'}
  if(video.seeking)return {status:'waiting'}
  const {time,rate,allowance,range}=request
  const near=position=>range?position>=range.from&&position<=range.to:position<=time+allowance&&position>=time-Math.max(.25,rate)
  if(state.blocked){
    if(!request.fuse||!near(video.currentTime))return {status:'waiting'}
    // Give the screenshot API a selector for this exact sampled element.
    const parts=[]
    let current=video
    while(current&&current!==document.documentElement&&parts.length<40){
      const parent=current.parentElement
      if(!parent)return {status:'waiting'}
      parts.unshift(current.localName+':nth-child('+([...parent.children].indexOf(current)+1)+')')
      current=parent
    }
    if(current!==document.documentElement)return {status:'waiting'}
    return {status:'canvas-unavailable',binding:state.binding,seek:state.seek,time:video.currentTime,selector:['html',...parts].join(' > ')}
  }
  const matching=[]
  for(let i=state.samples.length-1;i>=0;i--){
    const frame=state.samples[i]
    if(!near(frame.position)||matching.at(-1)?.signature===frame.signature||matching.at(-1)?.position===frame.position)continue
    matching.push(frame)
    if(request.single&&!range)break
  }
  // Small lettering is easier to read from one larger frame. Never redraw a
  // different scene in place of a pinned question or a requested time range.
  if(request.detail&&!range&&request.fuse&&video.readyState>=2&&Math.abs(video.currentTime-time)<=allowance&&video.videoWidth&&video.videoHeight){
    const canvas=document.createElement('canvas'),scale=Math.min(1,960/video.videoWidth,540/video.videoHeight)
    canvas.width=Math.max(1,Math.round(video.videoWidth*scale))
    canvas.height=Math.max(1,Math.round(video.videoHeight*scale))
    canvas.getContext('2d').drawImage(video,0,0,canvas.width,canvas.height)
    matching.splice(0,matching.length,{canvas,position:video.currentTime,capturedAt:Date.now()})
  }
  if(!matching.length)return {status:'waiting'}
  if(!request.fuse)return {status:'ready'}
  matching.reverse()
  let chosen=matching
  if(request.single)chosen=[matching.reduce((closest,frame)=>Math.abs(frame.position-time)<Math.abs(closest.position-time)?frame:closest)]
  else if(range&&matching.length>4)chosen=Array.from({length:4},(_,i)=>matching[Math.round(i*(matching.length-1)/3)])
  else if(!range&&matching.length>1){
    // Compression noise and small pans can change a hash on every frame.
    // Keep the newest frame and walk back to visually distinct moments.
    chosen=[matching.at(-1)]
    for(let i=matching.length-2;i>=0&&chosen.length<4;i--){
      const before=matching[i].pixels,after=chosen[0].pixels
      let delta=0
      for(let j=0;j<before.length;j+=4){
        delta+=Math.abs(before[j]-after[j])+Math.abs(before[j+1]-after[j+1])+Math.abs(before[j+2]-after[j+2])
      }
      if(delta>=before.length*3)chosen.unshift(matching[i])
    }
  }
  const width=chosen[0].canvas.width,height=chosen[0].canvas.height
  const panel=document.createElement('canvas'),context=panel.getContext('2d'),multi=chosen.length>1
  const label=multi?20:0
  panel.width=multi?width*2:width
  panel.height=multi?Math.ceil(chosen.length/2)*(height+label):height
  context.fillStyle='#151515';context.fillRect(0,0,panel.width,panel.height)
  context.fillStyle='#fff';context.font='13px sans-serif';context.textBaseline='middle'
  for(const [index,frame] of chosen.entries()){
    const x=index%2*width,y=Math.floor(index/2)*(height+label)
    const scale=Math.min(width/frame.canvas.width,height/frame.canvas.height)
    const w=frame.canvas.width*scale,h=frame.canvas.height*scale
    context.drawImage(frame.canvas,x+(width-w)/2,y+(height-h)/2,w,h)
    if(multi)context.fillText((index+1)+' · '+frame.position.toFixed(2)+'s',x+6,y+height+label/2,width-8)
  }
  let jpeg=panel.toDataURL('image/jpeg',request.detail ? .82 : .64)
  if(jpeg.length>request.transportLimit)jpeg=panel.toDataURL('image/jpeg',.43)
  if(jpeg.length>request.transportLimit){
    const compact=document.createElement('canvas')
    const scale=Math.min(.85,.86*Math.sqrt(request.transportLimit/jpeg.length))
    compact.width=Math.max(1,Math.floor(panel.width*scale));compact.height=Math.max(1,Math.floor(panel.height*scale))
    compact.getContext('2d').drawImage(panel,0,0,compact.width,compact.height)
    jpeg=compact.toDataURL('image/jpeg',.45)
  }
  if(jpeg.length>request.transportLimit)return {status:'waiting'}
  return {status:'ready',mode:multi?'fused':'single',positions:chosen.map(frame=>frame.position),capturedAt:chosen.at(-1).capturedAt,jpeg}
}

const pageExpression=request=>`(${captureInPage.toString()})(${JSON.stringify(request)})`
const jpeg=value=>Buffer.isBuffer(value)&&value.length>=4&&value[0]===0xff&&value[1]===0xd8&&value.at(-2)===0xff&&value.at(-1)===0xd9
const sameScope=(expected,actual)=>typeof expected==='string'&&expected===actual
const validTime=(value,request)=>Number.isFinite(value)&&value>=0&&(request.range?
  value>=request.range.from&&value<=request.range.to:
  value<=request.time+FRAME_ALLOWANCE&&value>=request.time-Math.max(.25,request.rate))
const waiting=()=>({status:'waiting',frames:[],timestamps:[]})
const unavailable=()=>({status:'unavailable',frames:[],timestamps:[]})

export class PlaybackFrames {
  #id=randomUUID()
  #probe=0
  #fallback
  #stopped=false

  async sample({browser,session,origin,url,source,time,rate=1,epoch=0,signal,fuse=true,single=false,detail=false,range}){
    signal?.throwIfAborted()
    if(this.#stopped||!browser?.evaluate||!session||!origin||!url||!source||!Number.isFinite(time)||time<0||!Number.isFinite(rate)||rate<=0||rate>16||!Number.isSafeInteger(epoch)||epoch<0)return unavailable()
    if(range&&(!Number.isFinite(range.from)||!Number.isFinite(range.to)||range.from<0||range.to<range.from))return unavailable()
    const request={id:this.#id,probe:++this.#probe,origin,url,source,time,rate,epoch,fuse,single:single||detail,detail,allowance:FRAME_ALLOWANCE,transportLimit:TRANSPORT_LIMIT,...(range?{range:{from:range.from,to:range.to}}:{})}
    let observation
    try{observation=await this.#evaluate(browser,session,request)}catch{signal?.throwIfAborted();return unavailable()}
    signal?.throwIfAborted()
    if(this.#stopped||!observation)return waiting()
    if(observation.status==='unavailable')return unavailable()
    if(observation.status==='canvas-unavailable'&&fuse&&browser.screenshot){
      // A scoped screenshot may be used when a raster can be viewed but the video canvas is not readable.
      if(this.#fallback)return waiting()
      this.#fallback=this.#screenshot({browser,session,request,observation,signal}).finally(()=>{this.#fallback=null})
      return this.#fallback
    }
    if(observation.status!=='ready')return waiting()
    if(!fuse)return {status:'ready',frames:[],timestamps:[]}
    const positions=observation.positions
    if(!Array.isArray(positions)||!positions.length||positions.length>(single?1:4)||positions.some((position,index)=>!validTime(position,request)||index>0&&position<=positions[index-1]))return waiting()
    const data=observation.jpeg
    if(typeof data!=='string'||data.length>TRANSPORT_LIMIT||!/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(data))return waiting()
    const bytes=Buffer.from(data.slice('data:image/jpeg;base64,'.length),'base64')
    if(!jpeg(bytes))return waiting()
    if(!Number.isFinite(observation.capturedAt)||observation.capturedAt<=0)return waiting()
    return this.#ready(bytes,positions,positions.length>1?'fused':'single',observation.capturedAt)
  }

  async #evaluate(browser,session,request){
    const raw=await browser.evaluate(pageExpression(request),{session,timeoutMs:2500})
    if(!sameScope(request.url,raw?.url)||raw.truncated||typeof raw.resultJson!=='string'||raw.resultJson.length>100_000)return null
    return JSON.parse(raw.resultJson)
  }

  #ready(bytes,timestamps,mode,capturedAt){
    return {status:'ready',frames:[{bytes,mediaType:'image/jpeg'}],timestamps,mode,capturedAt}
  }

  async #screenshot({browser,session,request,observation,signal}){
    if(!validTime(observation.time,request)||typeof observation.selector!=='string'||observation.selector.length>1400||!VISIBLE_VIDEO_SELECTOR.test(observation.selector))return waiting()
    const filename='orivii-playback-'+randomUUID()+'.jpg'
    let file,handle
    try{
      const before=browser.pageStamp?.(session)
      if(before?.url&&!sameScope(request.url,before.url))return waiting()
      signal?.throwIfAborted()
      const shot=await browser.screenshot({session,target:{css:observation.selector},format:'jpeg',quality:55,filename,fullPage:false})
      const capturedAt=Date.now()
      if(typeof shot?.path!=='string'||!path.isAbsolute(shot.path)||path.basename(shot.path)!==filename)return waiting()
      file=shot.path
      signal?.throwIfAborted()
      if(this.#stopped)return waiting()
      const after=await this.#evaluate(browser,session,request)
      const stamp=browser.pageStamp?.(session)
      if(after?.status!=='canvas-unavailable'||after.selector!==observation.selector||after.binding!==observation.binding||after.seek!==observation.seek||!validTime(after.time,request)||after.time<observation.time||stamp?.url&&!sameScope(request.url,stamp.url)||before?.generation!==undefined&&stamp?.generation!==before.generation)return waiting()
      const info=await fs.lstat(file)
      if(!info.isFile()||info.size>SCREENSHOT_LIMIT)return waiting()
      handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW)
      const opened=await handle.stat()
      if(!opened.isFile()||opened.size!==info.size||opened.ino!==info.ino||opened.dev!==info.dev)return waiting()
      const bytes=Buffer.alloc(opened.size)
      const {bytesRead}=await handle.read(bytes,0,bytes.length,0)
      signal?.throwIfAborted()
      if(this.#stopped||bytesRead!==bytes.length||!jpeg(bytes))return waiting()
      return this.#ready(bytes,[after.time],'screenshot',capturedAt)
    }catch{signal?.throwIfAborted();return waiting()}
    finally{await handle?.close().catch(()=>{});if(file)await fs.unlink(file).catch(()=>{})}
  }

  async stop({browser,session,origin}={}){
    this.#stopped=true
    if(browser?.evaluate&&session&&origin)await browser.evaluate(pageExpression({id:this.#id,origin,stop:true}),{session,timeoutMs:1500}).catch(()=>{})
  }
}
