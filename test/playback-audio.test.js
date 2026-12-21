import test from 'node:test'
import assert from 'node:assert/strict'
import {runInNewContext} from 'node:vm'
import {setImmediate as settle} from 'node:timers/promises'
import {PlaybackAudio,playbackAudioScript} from '../src/playback-audio.js'

const origin='https://example.com',url=origin+'/video',source=origin+'/example.mp4'
const player={origin,url,source,time:2,epoch:1,session:'media-fixture',paused:false,rate:1}

function pageFixture(){
  let audioTrackStops=0
  const track={readyState:'live',stop(){audioTrackStops++;this.readyState='ended'}}
  const processor={connect(){},disconnect(){},onaudioprocess:null}
  const sink={gain:{},connect(){},disconnect(){}}
  const context={
    state:'running',sampleRate:48000,
    createMediaStreamSource(){return {connect(){},disconnect(){}}},
    createScriptProcessor(){return processor},
    createGain(){return sink},
    async close(){this.state='closed'},
  }
  const video={
    isConnected:true,mediaKeys:null,currentSrc:source+'?fixture=1',
    paused:false,seeking:false,readyState:4,currentTime:0,playbackRate:1,
    getBoundingClientRect(){return {width:640,height:360,bottom:360,top:0}},
    addEventListener(){},removeEventListener(){},
    captureStream(){return {getAudioTracks:()=>[track],getTracks:()=>[track]}},
  }
  const world={
    window:{AudioContext:true},location:{origin,href:url},document:{querySelectorAll:()=>[video]},innerHeight:600,
    AudioContext:function AudioContext(){return context},MediaStream:function MediaStream(){},
    setTimeout,clearTimeout,btoa,
  }
  const evaluate=(options={})=>runInNewContext(playbackAudioScript({key:'fixture',...player,...options}),world)
  const feed=(seconds, amplitude)=>{
    for(let i=0;i<Math.ceil(seconds*48000/2048);i++){
      video.currentTime+=2048/48000
      const inputBuffer={getChannelData:()=>Float32Array.from({length:2048},(_,index)=>amplitude*Math.sin(index*.23))}
      processor.onaudioprocess({inputBuffer})
    }
  }
  return {evaluate,feed,video,track,get audioTrackStops(){return audioTrackStops}}
}

test('player capture returns bounded mono PCM from its rendered audio track',()=>{
  const page=pageFixture()
  try{
    assert.equal(page.evaluate().state,'listening')
    page.feed(2.5,.5)
    const packet=page.evaluate()
    assert.equal(packet.state,'audio')
    const pcm=Buffer.from(packet.data,'base64')
    assert.ok(pcm.length>60_000&&pcm.length<=64_000)
    assert.ok(pcm.some(byte=>byte!==0))
    assert.ok(packet.from>.4&&packet.to<=page.video.currentTime)
    page.feed(.8,0)
    assert.equal(page.evaluate().state,'silence')
    page.video.mediaKeys={}
    assert.equal(page.evaluate().state,'protected')
    assert.equal(page.audioTrackStops,1)
  }finally{page.evaluate({stop:true})}
})

test('capture rejects a different player, an unauthorized page and protected media',()=>{
  const page=pageFixture()
  assert.equal(page.evaluate({source:origin+'/other.mp4'}).state,'moved')
  assert.equal(page.evaluate({origin:'https://other.example'}).state,'moved')
  assert.equal(page.evaluate().state,'listening')
  page.video.currentSrc=origin+'/next.mp4'
  assert.equal(page.evaluate().state,'moved')
  assert.equal(page.audioTrackStops,1)
  page.video.mediaKeys={}
  assert.equal(page.evaluate({source:page.video.currentSrc}).state,'protected')
})

test('an explicit question drains sub-second PCM, then natural EOF releases the last samples exactly once',()=>{
  const page=pageFixture()
  try{
    assert.equal(page.evaluate().state,'listening')
    page.feed(.22,.3)
    assert.equal(page.evaluate().buffered,true)
    const first=page.evaluate({drain:true})
    assert.equal(first.state,'audio')
    assert.ok(Buffer.from(first.data,'base64').length<16000)
    page.feed(.17,.4)
    page.video.ended=true
    page.video.paused=true
    page.track.readyState='ended'
    const last=page.evaluate()
    assert.equal(last.state,'audio')
    assert.equal(last.ended,true)
    assert.ok(Math.abs(last.from-first.to)<.01)
    assert.equal(page.evaluate().state,'ended')
    assert.equal(page.audioTrackStops,1)
  }finally{page.evaluate({stop:true})}
})

function audioPacket(from,to){
  const data=Buffer.alloc(Math.round(16000*(to-from))*2,1).toString('base64')
  return {state:'audio',from,to,rate:1,position:to,data}
}

test('audio processing attaches actual playback times and discards an old seek epoch',async()=>{
  const answers=[],lengths=[]
  const transcriber={transcribe:bytes=>new Promise(resolve=>{lengths.push(bytes.length);answers.push(resolve)}),stop(){}}
  let packet=audioPacket(1,2.5)
  const browser={async evaluate(script){return {url,resultJson:JSON.stringify(script.endsWith('"stop":true})')?{state:'stopped'}:packet)}}}
  const audio=new PlaybackAudio({transcriber})
  try{
    await audio.sample({...player,browser})
    assert.equal(audio.status.state,'transcribing')
    packet=audioPacket(10,11.5)
    await audio.sample({...player,browser,time:11.5,epoch:2})
    answers.shift()([{start:.1,end:.7,text:'旧镜头'}])
    await settle()
    assert.deepEqual(audio.cues({time:11,epoch:2}),[])
    answers.shift()([{start:.25,end:.75,text:'刚播的新台词'}])
    await settle()
    assert.equal(audio.status.recognizedTo,11.5)
    assert.deepEqual(lengths,[48_000,48_000])
    assert.deepEqual(audio.cues({time:10.5,epoch:2}),[])
    assert.deepEqual(audio.cues({time:11,epoch:2}),[{from:10.25,to:10.75,text:'刚播的新台词',source:'playback-asr'}])
  }finally{await audio.stop()}
  assert.equal(audio.status.state,'disabled')
  assert.deepEqual(audio.cues({time:11,epoch:2}),[])
})

test('short contiguous captures are joined for speech and pausing flushes the last words',async()=>{
  const lengths=[]
  const audio=new PlaybackAudio({transcriber:{async transcribe(bytes){lengths.push(bytes.length);return []}}})
  let packet=audioPacket(0,.7)
  const browser={async evaluate(){return {url,resultJson:JSON.stringify(packet)}}}
  try{
    await audio.sample({...player,browser,time:.7})
    assert.deepEqual(lengths,[])
    packet=audioPacket(.7,1.4)
    await audio.sample({...player,browser,time:1.4})
    await settle()
    assert.deepEqual(lengths,[44_800])
    packet=audioPacket(1.4,2.1)
    await audio.sample({...player,browser,time:2.1})
    packet={state:'listening'}
    await audio.sample({...player,browser,time:2.1,paused:true})
    await settle()
    assert.deepEqual(lengths,[44_800,36_800])
  }finally{await audio.stop()}
})

test('an early rolling window keeps boundary context and emits a shared phrase once',async()=>{
  const lengths=[]
  const audio=new PlaybackAudio({transcriber:{async transcribe(bytes){
    lengths.push(bytes.length)
    return lengths.length===1?[{start:.9,end:1.19,text:'刚好'}]:[
      {start:.16,end:.4,text:'刚好'},
      {start:.2,end:.9,text:'刚好接上了'},
    ]
  }}})
  let packet
  const browser={async evaluate(){return {url,resultJson:JSON.stringify(packet)}}}
  const capture=async(from,to)=>{
    packet=audioPacket(from,to)
    await audio.sample({...player,browser,time:to})
    await settle()
  }
  try{
    await capture(0,.6)
    assert.deepEqual(lengths,[])
    await capture(.6,1.2)
    assert.deepEqual(lengths,[38_400])
    await capture(1.2,2.04)
    assert.deepEqual(lengths,[38_400,41_280])
    const cues=audio.cues({time:2.04,epoch:1})
    assert.deepEqual(cues.map(cue=>cue.text),['刚好','接上了'])
    assert.ok(Math.abs(cues[1].from-1.19)<.01)
  }finally{await audio.stop()}
})

test('overlapping transcript punctuation and capitalization may change without trimming part of a word',async()=>{
  for(const [first,next,suffix] of [
    ['海面上，灯塔。','灯塔亮起来了。','亮起来了。'],
    ['We count three.','Count, three flashes.','flashes.'],
    ['Look here.','Here the boat arrives.','the boat arrives.'],
    ['A lighthouse','Lighthouses at night','Lighthouses at night'],
    ['See me','Memory','Memory'],
  ]){
    let packet=audioPacket(0,1.2)
    const browser={async evaluate(){return {url,resultJson:JSON.stringify(packet)}}}
    const audio=new PlaybackAudio({transcriber:{async transcribe(){return [{start:.1,end:1.2,text:packet.from===0?first:next}]}}})
    try{
      await audio.sample({...player,time:1.2,browser})
      packet=audioPacket(1.2,2.2)
      await audio.sample({...player,time:2.2,browser})
      await audio.flush({epoch:1})
      assert.deepEqual(audio.cues({time:2.2,epoch:1}).map(cue=>cue.text),[first,suffix])
    }finally{await audio.stop()}
  }
})

test('a slow decoder preserves the newest contiguous PCM without unbounded backlog',async()=>{
  const answers=[],inputs=[]
  const audio=new PlaybackAudio({transcriber:{transcribe:bytes=>new Promise(resolve=>{inputs.push(bytes);answers.push(resolve)})}})
  let packet
  const browser={async evaluate(){return {url,resultJson:JSON.stringify(packet)}}}
  const capture=async(from,to,value)=>{
    packet={...audioPacket(from,to),data:Buffer.alloc(Math.round(16000*(to-from))*2,value).toString('base64')}
    await audio.sample({...player,browser,time:to})
  }
  try{
    await capture(0,1.2,1)
    for(let i=0;i<5;i++)await capture(1.2+i*.7,1.2+(i+1)*.7,i+2)
    assert.equal(inputs.length,1)
    answers.shift()([])
    await settle()
    assert.equal(inputs.length,2)
    assert.equal(inputs[1].length,88_000)
    assert.equal(inputs[1][0],3)
    assert.equal(inputs[1].at(-1),6)
    answers.shift()([{start:0,end:.4,text:'最近段'}])
    await settle()
    assert.ok(Math.abs(audio.cues({time:4.7,epoch:1})[0].from-1.95)<.01)
  }finally{
    for(const resolve of answers)resolve([])
    await audio.stop()
  }
})

test('wrong-page and truncated packets never get sent to the transcriber',async()=>{
  let calls=0
  const audio=new PlaybackAudio({transcriber:{transcribe(){calls++;return []}}})
  const packet=JSON.stringify(audioPacket(1,2))
  try{
    await audio.sample({...player,browser:{async evaluate(){return {url:origin+'/other',resultJson:packet}}}})
    await audio.sample({...player,browser:{async evaluate(){return {url,truncated:true,resultJson:packet}}}})
    await audio.sample({...player,browser:{async evaluate(){return {url,resultJson:JSON.stringify({state:'protected'})}}}})
    assert.equal(calls,0)
    assert.equal(audio.status.state,'unavailable')
    assert.match(audio.status.reason,/受保护/)
  }finally{await audio.stop()}
})

test('a question waits for in-flight capture and drains the browser only if it has buffered speech',async()=>{
  const pending=Promise.withResolvers()
  let calls=0,submitted=0
  const browser={async evaluate(script){
    if(script.includes('"stop":true'))return {url}
    if(++calls===1)return pending.promise
    assert.match(script,/"drain":true/)
    return {url,resultJson:JSON.stringify(audioPacket(1.65,2))}
  }}
  const audio=new PlaybackAudio({transcriber:{async transcribe(pcm){
    submitted=pcm.length
    return [{start:0,end:.35,text:'最后一词'}]
  }}})
  try{
    const capture=audio.sample({...player,browser})
    await audio.flush({epoch:2})
    const done=audio.flush({epoch:1})
    assert.equal(calls,1)
    assert.equal(audio.status.hasSpeech,false)
    pending.resolve({url,resultJson:JSON.stringify({state:'listening',buffered:true})})
    await Promise.all([capture,done])
    assert.equal(calls,2)
    assert.equal(submitted,11200)
    assert.equal(audio.status.hasSpeech,true)
    assert.equal(audio.cues(player)[0].text,'最后一词')
    await audio.flush({epoch:1})
    assert.equal(calls,2)
  }finally{await audio.stop()}
})

test('a slow decode preserves a short tail across silence, speed change and ongoing playback',async()=>{
  const decodes=[]
  const audio=new PlaybackAudio({transcriber:{transcribe(pcm){
    const job=Promise.withResolvers()
    decodes.push({...job,length:pcm.length})
    return job.promise
  }}})
  let packet
  const browser={async evaluate(){return {url,resultJson:JSON.stringify(packet)}}}
  const sample=async value=>{
    packet=value
    await audio.sample({...player,browser,time:value.to,rate:value.rate||1})
  }
  try{
    await sample(audioPacket(0,1.2))
    await sample(audioPacket(1.2,1.6))
    await sample({state:'silence',from:1.6,to:2.2})
    const answer=audio.flush({epoch:1})
    await sample({...audioPacket(0,1.2),from:2.2,to:4.6,position:4.6,rate:2})
    assert.equal(decodes.length,1)
    decodes[0].resolve([])
    await settle()
    assert.deepEqual(decodes.map(d=>d.length),[38400,27200])
    decodes[1].resolve([{start:.45,end:.84,text:'末句'}])
    await answer
    assert.equal(decodes.length,3)
    assert.equal(decodes[2].length,38400)
    assert.deepEqual(audio.cues(player).map(c=>c.text),['末句'])
    decodes[2].resolve([{start:.1,end:1,text:'倍速播放'}])
    await settle()
    const cue=audio.cues({...player,time:4.6}).at(-1)
    assert.ok(Math.abs(cue.from-2.4)<.01&&Math.abs(cue.to-4.2)<.01)
  }finally{await audio.stop()}
})

test('seeking drops both the old active decode and its sealed tail',async()=>{
  const pending=Promise.withResolvers()
  const lengths=[]
  const audio=new PlaybackAudio({transcriber:{transcribe(pcm){
    lengths.push(pcm.length)
    return lengths.length===1?pending.promise:[{start:0,end:.6,text:'新画面'}]
  }}})
  let packet=audioPacket(0,1.2)
  const browser={async evaluate(){return {url,resultJson:JSON.stringify(packet)}}}
  try{
    await audio.sample({...player,browser,time:1.2})
    packet=audioPacket(1.2,1.6)
    await audio.sample({...player,browser,time:1.6,paused:true})
    const done=audio.flush({epoch:1})
    packet=audioPacket(30,31.5)
    await audio.sample({...player,browser,time:31.5,epoch:2})
    pending.resolve([{start:0,end:1,text:'旧画面'}])
    await done
    await settle()
    assert.deepEqual(lengths,[38400,48000])
    assert.deepEqual(audio.cues(player),[])
    assert.equal(audio.cues({...player,time:31.5,epoch:2})[0].text,'新画面')
  }finally{await audio.stop()}
})
