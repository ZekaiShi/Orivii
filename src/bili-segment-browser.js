const JPEG_PREFIX='data:image/jpeg;base64,'
const FRAME_LIMIT=22000
const POINT_TOLERANCE=.15

function correctPart(value,bv,p){
  try{
    const url=new URL(value)
    const parts=url.searchParams.getAll('p')
    return url.origin==='https://www.bilibili.com'&&!url.username&&!url.password&&
      (url.pathname===`/video/${bv}/`||url.pathname===`/video/${bv}`)&&
      parts.length<=1&&(parts[0]??'1')===String(p)
  }catch{return false}
}

// This fixed script runs only in the browser service's throwaway context.
async function captureBiliPart({bv,p,from,to,sampleTimes,frameLimit,pointTolerance}){
  const sameVideo=()=>{
    const parts=new URLSearchParams(location.search).getAll('p')
    return location.origin==='https://www.bilibili.com'&&location.pathname.replace(/\/$/,'')===`/video/${bv}`&&
      parts.length<=1&&(parts[0]??'1')===String(p)
  }
  const status=(frameStatus,frames=[])=>({frameStatus,frames})
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  let video
  const deadline=performance.now()+3500
  while(sameVideo()&&performance.now()<deadline){
    video=document.querySelector('#bilibili-player video, .bpx-player-video-wrap video, .bilibili-player-video video')
    if(video?.mediaKeys)return status('protected')
    if(video?.readyState>=1&&Number.isFinite(video.duration)&&video.currentSrc)break
    video=null
    await wait(100)
  }
  if(!sameVideo())return status('wrong-video')
  if(!video||typeof video.requestVideoFrameCallback!=='function')return status('player-unavailable')
  const state=globalThis.__INITIAL_STATE__,data=state?.videoData
  if((state?.bvid||data?.bvid)&&(state?.bvid||data?.bvid)!==bv)return status('wrong-video')
  if(state?.p!=null&&Number(state.p)!==p)return status('wrong-part')
  if(p>1&&state?.p==null){
    const part=Array.isArray(data?.pages)?data.pages.find(part=>Number(part.page)===p):null
    if(!part?.cid||Number(state?.cid)!==Number(part.cid))return status('wrong-part')
  }

  const source=video.currentSrc
  let encrypted=false
  const markEncrypted=()=>{encrypted=true}
  const valid=()=>sameVideo()&&video.isConnected&&video.currentSrc===source&&!video.mediaKeys&&!encrypted
  const inRange=time=>Number.isFinite(time)&&time>=0&&(from===to?Math.abs(time-from)<=pointTolerance:time>=from&&time<=to)
  const canv=document.createElement('canvas')
  const frameAt=time=>new Promise(resolve=>{
    let callback
    const finish=value=>{
      clearTimeout(timer)
      if(callback!==undefined)video.cancelVideoFrameCallback?.(callback)
      resolve(value)
    }
    const timer=setTimeout(()=>finish(null),1800)
    const schedule=()=>{callback=video.requestVideoFrameCallback((_now,metadata)=>{
      callback=undefined
      if(!valid())return finish(null)
      const actual=metadata?.mediaTime
      if(video.readyState<2||!inRange(actual)||Math.abs(actual-time)>pointTolerance)return schedule()
      if(!video.videoWidth||!video.videoHeight)return finish(null)
      try{
        const scale=Math.min(1,440/video.videoWidth,248/video.videoHeight)
        canv.width=Math.max(1,Math.round(video.videoWidth*scale))
        canv.height=Math.max(1,Math.round(video.videoHeight*scale))
        canv.getContext('2d').drawImage(video,0,0,canv.width,canv.height)
        let jpeg=canv.toDataURL('image/jpeg',.64)
        if(jpeg.length>frameLimit)jpeg=canv.toDataURL('image/jpeg',.42)
        finish(jpeg.length<=frameLimit?{time:actual,jpeg}:null)
      }catch{finish({blocked:true})}
    })}
    try{schedule();video.currentTime=time}catch{finish(null)}
  })

  const frames=[]
  video.addEventListener('encrypted',markEncrypted)
  try{
    video.pause()
    for(const time of sampleTimes){
      if(!valid())break
      if(time>=video.duration)continue
      const frame=await frameAt(time)
      if(frame?.blocked)return status('canvas-unavailable')
      if(frame&&(!frames.length||frame.time>frames.at(-1).time))frames.push(frame)
    }
    if(!valid())return status(encrypted||video.mediaKeys?'protected':'wrong-video')
    return status(frames.length?'ready':'no-timestamped-frame',frames)
  }finally{video.removeEventListener('encrypted',markEncrypted)}
}

const userScript=`// ==UserScript==
// @name Orivii Bilibili Segment
// @match https://www.bilibili.com/video/*
// @grant none
// ==/UserScript==
`

export async function readBrowserBiliSegment(services,{bv,p=1,from,to=from},signal){
  signal?.throwIfAborted()
  const empty=frameStatus=>({frames:[],frameTimes:[],frameStatus})
  const browser=services.browser
  if(!browser?.runUserscript)return empty('browser-unavailable')
  if(typeof bv!=='string'||!/^BV[0-9A-Za-z]{10}$/.test(bv)||!Number.isInteger(p)||p<1||p>10000||
    !Number.isFinite(from)||!Number.isFinite(to)||from<0||to<from)return empty('invalid-segment')
  const length=to-from,count=Math.min(4,Math.max(1,Math.floor(length/.5)))
  const sampleTimes=Array.from({length:count},(_,index)=>from+length*((index+.5)/count))
  const url=`https://www.bilibili.com/video/${bv}/?p=${p}`
  const script=userScript+`return (${captureBiliPart.toString()})(${JSON.stringify({bv,p,from,to,sampleTimes,frameLimit:FRAME_LIMIT,pointTolerance:POINT_TOLERANCE})})`
  const timeout=AbortSignal.timeout(24000),deadline=signal?AbortSignal.any([signal,timeout]):timeout
  try{
    const result=await browser.runUserscript(url,script,{signal:deadline,timeoutMs:12000,anonymous:true})
    deadline.throwIfAborted()
    if(!correctPart(result?.url,bv,p)||result.truncated||typeof result.resultJson!=='string'||result.resultJson.length>90000)return empty('invalid-browser-response')
    const {frames:items,frameStatus}=JSON.parse(result.resultJson)
    if(!Array.isArray(items)||items.length>sampleTimes.length)return empty('invalid-browser-response')
    if(!items.length)return empty(['protected','canvas-unavailable','player-unavailable','wrong-part','wrong-video','no-timestamped-frame'].includes(frameStatus)?frameStatus:'no-timestamped-frame')
    if(frameStatus!=='ready')return empty('invalid-browser-response')
    const frames=[],frameTimes=[]
    for(const {time,jpeg} of items){
      if(!Number.isFinite(time)||time<0||time<=frameTimes.at(-1)||
        (from===to?Math.abs(time-from)>POINT_TOLERANCE:time<from||time>to)||
        !sampleTimes.some(target=>Math.abs(target-time)<=POINT_TOLERANCE)||
        typeof jpeg!=='string'||jpeg.length>FRAME_LIMIT||!/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(jpeg))return empty('invalid-browser-response')
      const bytes=Buffer.from(jpeg.slice(JPEG_PREFIX.length),'base64')
      if(bytes.length<4||bytes[0]!==255||bytes[1]!==216||bytes.at(-2)!==255||bytes.at(-1)!==217)return empty('invalid-browser-response')
      frames.push({bytes,mediaType:'image/jpeg'});frameTimes.push(time)
    }
    return {frames,frameTimes,source:'bilibili-player',frameStatus:'ready'}
  }catch{
    signal?.throwIfAborted()
    return empty(timeout.aborted?'browser-timeout':'browser-unavailable')
  }
}
