import test from 'node:test'
import assert from 'node:assert/strict'
import {promisify} from 'node:util'
import {execFile} from 'node:child_process'
import fs from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {availableBiliTools,biliSegmentTool,readBiliSegment} from '../src/bili.js'
import {cachedBiliImages,importBiliImages,readBiliSubtitleData,stopSegmentTranscription} from '../src/bili-images.js'
import {LocalPlaybackTranscriber} from '../src/playback-audio.js'

const bv='BV1fixture00'
const run=promisify(execFile)

test('segment reads only precise registered subtitle cues and leaves broad preview tools disabled while co-viewing',async()=>{
  const request={bv,p:2,from:18,to:24},calls=[]
  const tool={name:'bili_watch',parameters:{type:'object',properties:{command:{type:'string'}}}}
  const services={tools:{get:name=>name===tool.name?tool:null,schemas:()=>[tool],async execute({name,arguments:args}){
    calls.push({name,args})
    return {value:{ok:true,text:JSON.stringify({video:{bv,p:2},timeline:{exact:true,source:'official-subtitle'},cues:[
      {from:17,to:19,content:'跨出起点'}, {from:19,to:21,content:'区间内的话'}, {from:23,to:25,content:'跨出终点'},
    ]})}}
  }}}
  assert.ok(availableBiliTools(services).includes(biliSegmentTool))
  assert.deepEqual(availableBiliTools(services,{companionActive:true}),[])
  const clip=await readBiliSegment(services,request,undefined,{includeFrames:false,captureImages:async()=>assert.fail('no image decoding requested')})
  assert.deepEqual(calls,[{name:'bili_watch',args:{command:'sub',bv,p:2,format:'json',full:true}}])
  assert.equal(clip.frameStatus,'skipped')
  assert.equal(clip.subtitleStatus,'official')
  assert.deepEqual(clip.cues,[{from:19,to:21,text:'区间内的话',source:'subtitle'}])
  assert.doesNotMatch(clip.content,/跨出起点|跨出终点/)
  await assert.rejects(()=>readBiliSegment(services,{...request,to:100}),/最长 60 秒/)
  const active=await readBiliSegment(services,request,undefined,{subtitles:false,cachedOnly:true,captureImages:async(result,args,{segment})=>{
    assert.equal(result,null)
    assert.deepEqual(segment.times,[19,21,23])
    assert.equal(args.p,2)
    return {frames:[{bytes:Buffer.from('transient'),mediaType:'image/jpeg'}],frameTimes:[21],frameStatus:'partial'}
  }})
  assert.equal(calls.length,1)
  assert.deepEqual(active.frameTimes,[21])
  assert.equal(active.frames.length,1)
  assert.doesNotMatch(active.content,/transient|"bytes"/)
})

test('exact segment lookup does not substitute preview, wrong part or another time even for the same BV',async()=>{
  const row=(id,p,time,requestedTime,timeAccuracy)=>({id,source:{kind:'bilibili-frame',bv,p,time,requestedTime,timeAccuracy,index:1,variant:'fixture'}})
  const preview=row('preview',1,38,38,'preview-estimate'),wrongPart=row('wrong-p',2,38,38,'source-frame')
  const otherTime=row('other-time',1,39,39,'source-frame'),exact=row('exact',1,38.03,38,'source-frame')
  const requestedOnly=row('seek-target',1,38,38,'requested-frame'),rows=[preview,wrongPart,otherTime]
  const files={list:async()=>({files:rows})}
  const request={bv,p:1,from:38,to:38,times:[38]}
  assert.equal(await cachedBiliImages(files,request),null)
  rows.push(requestedOnly)
  assert.equal((await cachedBiliImages(files,request)).images[0].id,'seek-target')
  assert.equal(await cachedBiliImages(files,{...request,requireSourceFrame:true}),null)
  rows.push(exact)
  const cache=await cachedBiliImages(files,{...request,requireSourceFrame:true})
  assert.equal(cache.images[0].id,'exact')
  assert.equal(cache.images[0].time,38.03)
})

test('browser fallback drops frame bytes and out-of-range timestamps from the segment tool transcript',async()=>{
  const frame={bytes:Buffer.from('borrowed evidence'),mediaType:'image/jpeg'}
  const clip=await readBiliSegment({},{bv,from:15,to:20},undefined,{subtitles:false,captureImages:async()=>({frameStatus:'cache-missing'}),
    fallbackFrames:({p})=>{assert.equal(p,1);return {frames:[frame,frame,frame],frameTimes:[16,16,21]}}})
  assert.equal(clip.source,'browser-seek')
  assert.equal(clip.frameStatus,'partial')
  assert.deepEqual(clip.frames,[frame])
  assert.deepEqual(clip.frameTimes,[16])
  assert.doesNotMatch(clip.content,/borrowed evidence|"bytes"/)
})

test('local dialogue and frame extraction overlap; a cold plugin download allows one cache retry',async()=>{
  const request={bv,from:5,to:10}
  let releases,reading=false
  const gate=new Promise(resolve=>{releases=resolve})
  const result=readBiliSegment({},request,undefined,{cachedOnly:true,captureImages:async(_result,_args,{audioOnly})=>{
    if(audioOnly){reading=true;return {cues:[{from:5,to:6,text:'示例',source:'asr'}]}}
    await gate
    return {frames:[{bytes:Buffer.from('frame')}],frameTimes:[7.5]}
  }})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(reading,true)
  releases()
  assert.equal((await result).subtitleStatus,'local-asr')
  const tool={name:'bili_watch',parameters:{type:'object',properties:{at:{type:'string'}}}}
  const services={tools:{get:()=>tool,schemas:()=>[tool],async execute(){return {value:{ok:true}}}}}
  let attempts=0
  const clip=await readBiliSegment(services,request,undefined,{captureImages:async(result,_args,{audioOnly})=>{
    if(audioOnly&&++attempts===2)return {cues:[{from:5,to:6,text:'下载后取得',source:'asr'}]}
    return result?{source:'plugin-at',images:[{time:6}]}:{frameStatus:'cache-missing'}
  }})
  assert.equal(attempts,2)
  assert.equal(clip.cues[0].text,'下载后取得')
})

async function videoFixture(t){
  const ffmpeg=process.platform==='win32'?'ffmpeg.exe':'ffmpeg'
  try{await run(ffmpeg,['-version'],{timeout:3000})}catch(error){
    if(error.code==='ENOENT'){t.skip('FFmpeg is not installed');return}
    throw error
  }
  const root=await fs.mkdtemp(path.join(tmpdir(),'orivii-bili-segment-')),cache=path.join(root,'bili-watch','cache')
  const name=`${bv}-p1-30s`,directory=path.join(cache,'frames',name)
  const env=Object.fromEntries(['DSH_HOME','BILI_WATCH_DEPS','BILI_WATCH_CACHE','BILI_WATCH_FFMPEG'].map(key=>[key,process.env[key]]))
  process.env.DSH_HOME=root;process.env.BILI_WATCH_DEPS=path.join(root,'deps');process.env.BILI_WATCH_CACHE=cache;process.env.BILI_WATCH_FFMPEG=ffmpeg
  t.after(async()=>{
    for(const [key,value] of Object.entries(env))if(value===undefined)delete process.env[key];else process.env[key]=value
    await fs.rm(root,{recursive:true,force:true})
  })
  await fs.mkdir(directory,{recursive:true})
  await fs.writeFile(path.join(cache,'.bili-watch-root'),'test only')
  await fs.writeFile(path.join(directory,'manifest.json'),JSON.stringify({ok:true,bv,p:1,files:[]}))
  return {ffmpeg,root,cache,directory}
}

test('plugin-owned cached MP4 yields only verified in-range source frames and keeps companion capture transient',async t=>{
  const fixture=await videoFixture(t)
  if(!fixture)return
  const {ffmpeg,root,cache,directory}=fixture
  const subtitleDir=path.join(cache,`${bv}_fixture`),subtitle=path.join(subtitleDir,'sub.abc123.tool.txt')
  await fs.mkdir(subtitleDir)
  await fs.writeFile(subtitle,'{"cues":[{"from":1,"to":2,"content":"示例台词"}]}')
  const note=reference=>`（全文 20400 字，超限，JSON 已整体落盘；不要按下面内容尝试 JSON.parse，用 read 打开文件看完整结果。已存：${reference}）`
  assert.equal((await readBiliSubtitleData(note(subtitle),bv)).cues[0].content,'示例台词')
  assert.equal(await readBiliSubtitleData(note(path.join(root,'sub.abc123.tool.txt')),bv),null)
  await run(ffmpeg,['-nostdin','-loglevel','error','-f','lavfi','-i','testsrc2=size=128x72:rate=30:duration=2','-c:v','mpeg4','-threads','1',path.join(directory,bv+'.mp4')],{timeout:5000})
  const opts={subtitles:false,cachedOnly:true,captureImages:(result,args,options)=>importBiliImages({cacheImage:()=>assert.fail('transient frame persisted')},result,args,undefined,{...options,transient:true})}
  const clip=await readBiliSegment({},{bv,p:1,from:.34,to:1.74},undefined,opts)
  assert.equal(clip.frameStatus,'ready')
  assert.equal(clip.source,'cached-video')
  assert.deepEqual(clip.images,[])
  assert.equal(clip.frames.length,2)
  assert.ok(clip.frameTimes.every(time=>time>=.34&&time<=1.74))
  assert.ok(clip.frameTimes[1]>clip.frameTimes[0])
  assert.notDeepEqual(clip.frames[0].bytes,clip.frames[1].bytes)
  const missing=await readBiliSegment({},{bv,p:2,from:.34,to:1.74},undefined,opts)
  assert.equal(missing.frameStatus,'cache-missing')
  assert.deepEqual(missing.frameTimes,[])
})

test('cached PCM stays within the requested time, serializes worker use, and is discarded on owner shutdown',async t=>{
  const fixture=await videoFixture(t)
  if(!fixture)return
  const {ffmpeg,directory}=fixture
  await run(ffmpeg,['-nostdin','-loglevel','error','-f','lavfi','-i','sine=frequency=440:sample_rate=16000:duration=16',
    '-c:a','aac','-threads','1',path.join(directory,bv+'.mp4')],{timeout:5000})
  const first={},second={},workers=[],windows=[]
  let busy=false
  t.after(()=>{stopSegmentTranscription(first);stopSegmentTranscription(second)})
  t.mock.method(LocalPlaybackTranscriber.prototype,'transcribe',async function(pcm){
    assert.equal(busy,false)
    busy=true
    await new Promise(resolve=>setImmediate(resolve))
    workers.push(this)
    windows.push(pcm.length/32000)
    busy=false
    return [{start:0,end:pcm.length/32000+.02,text:'声轨'},{start:-1,end:1,text:'错误'},{start:20,end:21,text:'错误'}]
  })
  const read=(files,from,to)=>readBiliSegment({},{bv,from,to},undefined,{cachedOnly:true,includeFrames:false,
    captureImages:(result,args,options)=>importBiliImages(files,result,args,undefined,options)})
  const [a,b]=await Promise.all([read(first,1.125,14.625),read(first,5,6)])
  const c=await read(second,2,4)
  assert.deepEqual(a.cues.map(c=>[c.from,c.to]),[[1.125,13.125],[13.125,14.625]])
  assert.equal(b.cues[0].to,6)
  assert.equal(c.cues[0].to,4)
  assert.deepEqual(windows.slice(0,3).sort((a,b)=>a-b),[1,1.5,12])
  assert.ok(workers.slice(0,3).every(worker=>worker===workers[0]))
  assert.notEqual(workers[3],workers[0])
  const pending=read(first,3,4)
  stopSegmentTranscription(first)
  await assert.rejects(pending,{name:'AbortError'})
  await assert.rejects(read(first,3,4),{name:'AbortError'})
  assert.equal(workers.length,4)
})
