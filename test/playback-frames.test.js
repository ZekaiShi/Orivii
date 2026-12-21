import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {promises as fs} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {PlaybackFrames} from '../src/playback-frames.js'

const url='https://video.example/watch?p=2',origin=new URL(url).origin
const source='https://video.example/media.mp4'
const jpeg=Buffer.from([0xff,0xd8,1,0xff,0xd9])

function playerFixture({tainted=false,frameEvents=true}={}){
  const listeners=new Map(),callbacks=new Map(),timers=new Set()
  let next=0,renderedCount=0,encodes=0,encodedSize
  const list=[]
  const documentElement={localName:'html',children:[]}
  const body={localName:'body',parentElement:documentElement,children:list};documentElement.children.push(body)
  const video={localName:'video',parentElement:body,currentSrc:source+'?lease=local',currentTime:0,videoWidth:1280,videoHeight:720,color:8,
    readyState:3,isConnected:true,seeking:false,getBoundingClientRect:()=>({width:600,height:338,bottom:370,top:32}),
    addEventListener:(event,fn)=>listeners.set(event,fn),removeEventListener:event=>listeners.delete(event)}
  const schedule=fn=>{const token=++next;callbacks.set(token,fn);return token}
  const cancel=token=>callbacks.delete(token)
  if(frameEvents){video.requestVideoFrameCallback=schedule;video.cancelVideoFrameCallback=cancel}
  list.push(video)
  const location={href:url,origin}
  const document={documentElement,querySelectorAll:()=>list,createElement:()=>{
    const canvas={color:0,width:0,height:0,toDataURL(){encodes++;encodedSize=[canvas.width,canvas.height];return 'data:image/jpeg;base64,'+jpeg.toString('base64')}}
    canvas.getContext=()=>({
      drawImage(image){canvas.color=image.color},
      getImageData(){if(tainted)throw new Error('canvas unavailable');return {data:Uint8Array.from([canvas.color,0,0,255])}},
      fillRect(){},fillText(){},
    })
    return canvas
  }}
  const realm=vm.createContext({location,document,innerHeight:800,requestAnimationFrame:schedule,cancelAnimationFrame:cancel,setTimeout(fn){const token=++next;timers.add(token);return token},clearTimeout(token){timers.delete(token)}})
  const browser={evaluate:async expression=>({url:location.href,resultJson:JSON.stringify(vm.runInContext(expression,realm))}),pageStamp:()=>({url:location.href,generation:1})}
  const render=(count,time,color=count*16)=>{
    video.currentTime=time;video.color=color
    renderedCount=count
    for(const [token,callback] of [...callbacks]){callbacks.delete(token);callback(0,frameEvents?{presentedFrames:renderedCount,mediaTime:time}:undefined)}
  }
  const fire=event=>listeners.get(event)?.()
  return {video,browser,render,fire,location,callbacks,timers,readEncodes:()=>encodes,encodedSize:()=>encodedSize}
}

const options=(fixture,extra={})=>({browser:fixture.browser,session:'session:test',origin,url,source,time:0,epoch:0,...extra})

test('takes one of every three presented frames and sends one ordered composite',async()=>{
  const fixture=playerFixture(),frames=new PlaybackFrames()
  const warm=await frames.sample(options(fixture,{fuse:false}))
  assert.equal(warm.status,'ready');assert.equal(warm.frames.length,0);assert.equal(fixture.readEncodes(),0)
  for(let i=1;i<=12;i++)fixture.render(i,i*.04)
  const result=await frames.sample(options(fixture,{time:.48}))
  assert.equal(result.mode,'fused');assert.equal(result.frames.length,1)
  assert.deepEqual(result.timestamps,[.12,.24,.36,.48])
  assert.deepEqual(result.frames[0].bytes,jpeg)
  assert.equal(fixture.readEncodes(),1)
  const still=await frames.sample(options(fixture,{time:.48,single:true}))
  assert.equal(still.mode,'single');assert.deepEqual(still.timestamps,[.48])
  const pinned=await frames.sample(options(fixture,{time:.24}))
  assert.equal(pinned.timestamps.at(-1),.36,'allows transport clock tolerance while staying near the pinned position')
  await frames.stop(options(fixture))
  assert.equal(fixture.callbacks.size,0);assert.equal(fixture.timers.size,0)
  assert.equal((await frames.sample(options(fixture))).status,'unavailable')
})

test('a detail question reads a larger current frame without substituting it for a pinned past frame',async()=>{
  const fixture=playerFixture(),frames=new PlaybackFrames()
  await frames.sample(options(fixture,{fuse:false}))
  fixture.render(3,.2,48)
  fixture.render(6,.4,80)
  const detail=await frames.sample(options(fixture,{detail:true,time:.4}))
  assert.deepEqual(detail.timestamps,[.4])
  assert.deepEqual(fixture.encodedSize(),[960,540])
  const earlier=await frames.sample(options(fixture,{detail:true,time:.2}))
  assert.deepEqual(earlier.timestamps,[.2])
  assert.deepEqual(fixture.encodedSize(),[480,270])
  await frames.stop(options(fixture))
})

test('low-level compression changes do not crowd out the preceding scene',async()=>{
  const fixture=playerFixture(),frames=new PlaybackFrames()
  await frames.sample(options(fixture,{fuse:false}))
  for(let n=1;n<=6;n++)fixture.render(3*n,n/10,n%2?96:104)
  const result=await frames.sample(options(fixture,{time:.6}))
  assert.deepEqual(result.timestamps,[0,.6])
  await frames.stop(options(fixture))
})

test('starts fresh on seeks and blocks stale host epochs and protected media',async()=>{
  const fixture=playerFixture(),frames=new PlaybackFrames()
  await frames.sample(options(fixture,{fuse:false}))
  fixture.render(3,1)
  fixture.video.seeking=true;fixture.fire('seeking');fixture.video.currentTime=30
  assert.equal((await frames.sample(options(fixture,{time:1}))).status,'waiting')
  fixture.video.seeking=false;fixture.fire('seeked')
  const next=await frames.sample(options(fixture,{time:30,epoch:1}))
  assert.deepEqual(next.timestamps,[30])
  assert.equal((await frames.sample(options(fixture,{time:30,epoch:0}))).status,'waiting')
  fixture.fire('encrypted')
  assert.equal((await frames.sample(options(fixture,{time:30,epoch:2}))).status,'unavailable')
  fixture.location.href='https://video.example/watch?p=3'
  assert.equal((await frames.sample(options(fixture,{time:30,epoch:2}))).status,'waiting')
})

test('fallback frame timing deduplicates equal images when frame callbacks are absent',async()=>{
  const fixture=playerFixture({frameEvents:false}),frames=new PlaybackFrames()
  await frames.sample(options(fixture,{fuse:false}))
  fixture.render(3,.13,24);fixture.render(6,.27,24);fixture.render(9,.41,24)
  const result=await frames.sample(options(fixture,{time:.41}))
  assert.deepEqual(result.timestamps,[0,.41])
})

test('takes a verified element screenshot only on requested canvas fallback',async t=>{
  const fixture=playerFixture({tainted:true}),frames=new PlaybackFrames()
  const directory=await fs.mkdtemp(path.join(tmpdir(),'orivii-playback-test-'))
  t.after(()=>fs.rmdir(directory))
  let shots=0,seekDuringShot=false
  fixture.browser.screenshot=async({target,filename})=>{
    assert.equal(target.css,'html > body:nth-child(1) > video:nth-child(1)')
    shots++
    const file=path.join(directory,filename)
    await fs.writeFile(file,jpeg)
    if(seekDuringShot){fixture.fire('seeking');fixture.video.currentTime=20;fixture.fire('seeked')}
    return {path:file}
  }
  assert.equal((await frames.sample(options(fixture,{fuse:false}))).status,'waiting')
  assert.equal(shots,0)
  const result=await frames.sample(options(fixture))
  assert.equal(result.mode,'screenshot');assert.deepEqual(result.timestamps,[0]);assert.deepEqual(result.frames[0].bytes,jpeg)
  assert.deepEqual(await fs.readdir(directory),[])
  seekDuringShot=true
  assert.equal((await frames.sample(options(fixture))).status,'waiting')
  assert.equal(shots,2);assert.deepEqual(await fs.readdir(directory),[])
  fixture.video.mediaKeys={}
  assert.equal((await frames.sample(options(fixture,{time:20}))).status,'unavailable')
  assert.equal(shots,2)
})
