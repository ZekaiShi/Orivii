import assert from 'node:assert/strict'
import test from 'node:test'
import {runInNewContext} from 'node:vm'
import {readBrowserBiliSegment} from '../src/bili-segment-browser.js'

const bv='BV1bPno6bEvP',url=`https://www.bilibili.com/video/${bv}/?p=1`
const jpg=Buffer.from([255,216,255,217])
const jpeg='data:image/jpeg;base64,'+jpg.toString('base64')

test('the isolated player captures only presented timestamps and leaves the main player untouched',async()=>{
  const requested=[],callbacks=new Map()
  let operations=0
  const video={readyState:2,duration:50,videoWidth:640,videoHeight:360,currentSrc:'blob:player',isConnected:true,
    pause(){operations++},addEventListener(){},removeEventListener(){},
    requestVideoFrameCallback(callback){const id=callbacks.size+1;callbacks.set(id,callback);return id},
    cancelVideoFrameCallback(id){callbacks.delete(id)},
    set currentTime(time){
      requested.push(time)
      setImmediate(()=>{for(const [id,callback] of callbacks){callbacks.delete(id);callback(0,{mediaTime:time-.02})}})
    }}
  const document={querySelector:()=>video,createElement:()=>({getContext:()=>({drawImage(){}}),toDataURL:()=>jpeg})}
  const browser={async runUserscript(target,source,options){
    assert.equal(target,url)
    assert.match(source,/^\/\/ ==UserScript==/)
    assert.equal(options.signal.aborted,false)
    assert.equal(options.anonymous,true)
    const result=await runInNewContext(`(async()=>{${source}})()`,{document,location:new URL(url),URLSearchParams,performance,setTimeout,clearTimeout})
    return {url,resultJson:JSON.stringify(result),truncated:false}
  }}
  const result=await readBrowserBiliSegment({browser},{bv,from:16,to:24})
  assert.equal(operations,1)
  assert.deepEqual(requested,[17,19,21,23])
  assert.deepEqual(result.frameTimes,requested.map(time=>time-.02))
  assert.equal(result.frames.length,4)
  assert.ok(result.frames.every(frame=>frame.mediaType==='image/jpeg'&&frame.bytes.equals(jpg)))
})

test('wrong part, off-range images, duplicates and protected playback yield no frames',async()=>{
  const request={bv,from:16,to:24},items=[{time:17,jpeg},{time:19,jpeg}]
  const responses=[
    {url:url.replace('p=1','p=2'),resultJson:JSON.stringify({frameStatus:'ready',frames:items})},
    {url,resultJson:JSON.stringify({frameStatus:'ready',frames:[...items,{time:25,jpeg}]})},
    {url,resultJson:JSON.stringify({frameStatus:'ready',frames:[items[0],items[0]]})},
    {url,resultJson:JSON.stringify({frames:[],frameStatus:'protected'})},
  ]
  const browser={async runUserscript(){return responses.shift()}}
  for(const expected of ['invalid-browser-response','invalid-browser-response','invalid-browser-response','protected']){
    assert.deepEqual(await readBrowserBiliSegment({browser},request),{frames:[],frameTimes:[],frameStatus:expected})
  }
})

test('segment browser forwards cancellation without opening a new page after abort',async()=>{
  const controller=new AbortController();let calls=0
  const browser={async runUserscript(_url,_source,{signal}){
    calls++
    controller.abort()
    signal.throwIfAborted()
  }}
  await assert.rejects(readBrowserBiliSegment({browser},{bv,from:16,to:24},controller.signal),{name:'AbortError'})
  await assert.rejects(readBrowserBiliSegment({browser},{bv,from:16,to:24},controller.signal),{name:'AbortError'})
  assert.equal(calls,1)
})
