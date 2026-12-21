import test from 'node:test'
import assert from 'node:assert/strict'
import {CompanionMedia,parseSubtitles,watchedIntervals} from '../src/media.js'
import {mediaStatusLabel} from '../src/core.js'

async function fixture(t,{audio,frames,url='https://example.org/player'}={}){
  const chatId='fixture'
  let now=1000
  const video={url,source:'a',time:0,rate:1,seekCount:0,paused:true,cues:[]}
  const stored=[]
  const state={catalog:{liveSettings:{mediaEnabled:true},chats:[{id:chatId}]}}
  const vault={meta:{id:'test'},read:async()=>state,transaction:async fn=>fn(state),putMessage:async m=>stored.push(m)}
  const browser={open:async()=>{},status:async()=>({headless:false}),evaluate:async()=>({url,resultJson:JSON.stringify(video)})}
  const media=new CompanionMedia({vault,services:{browser},engine:{},liveVideoQA:true,validate:async()=>new URL(url),now:()=>now,
    createAudio:()=>audio,createFrames:()=>frames||{sample:async()=>({status:'waiting'}),stop:async()=>{}}})
  t.after(()=>media.stop())
  await media.start({url,chatId,mode:'video',listen:Boolean(audio)},'fixture')
  clearInterval(media.active.timer)
  async function poll(time,cues=[],extra={}){
    now+=300
    Object.assign(video,{time,cues,paused:false},extra)
    await media.sample()
  }
  return {media,poll,stored}
}

test('native captions survive removal from activeCues, but never a seek across missing words',async t=>{
  const {media,poll,stored}=await fixture(t)
  const cue={from:0,to:.66,text:'已完成的短句'}
  await poll(.3,[cue])
  await poll(.6,[cue])
  assert.doesNotMatch((await media.context(false)).text,/短句/)
  assert.equal(stored.length,0)
  await poll(.9)
  assert.match((await media.context(false)).text,/已完成的短句/)
  assert.equal(stored.length,1)
  await poll(1.2,[{from:1,to:1.45,text:'拖动时未播完'}])
  await poll(1.5,[],{seekCount:1})
  await poll(1.8)
  assert.doesNotMatch((await media.context(false)).text,/拖动时/)
  assert.equal(stored.length,1)
  assert.deepEqual(media.active.watched,[[0,1.2],[1.5,1.8]])
  const prior={time:1.25,rate:1,paused:false,source:'a'}
  assert.deepEqual(watchedIntervals([[0,1.2]],prior,{...prior,time:1.4},300),[[0,1.2],[1.25,1.4]])
  await poll(0,[],{source:'b'})
  assert.doesNotMatch((await media.context(false)).text,/短句/)
})

test('subtitle files stay scoped to a single part and only contribute played lines',async t=>{
  const {media,poll}=await fixture(t)
  const expected={bv:'BV1bPno6bEvP',p:2}
  const clip={timeline:{exact:true},video:expected,cues:[{from:2,to:3,text:'后面'},{from:0,to:.31,content:'前面'},null]}
  const result={value:{text:JSON.stringify(clip)}}
  assert.deepEqual(parseSubtitles(result,{...expected,p:1}),[])
  const cues=parseSubtitles(result,expected)
  assert.deepEqual(cues.map(c=>c.text),['前面','后面'])
  media.active.cues=cues
  await poll(.3)
  assert.doesNotMatch((await media.context(false)).text,/前面|后面/)
  await poll(.6)
  const {text}=await media.context(false)
  assert.match(text,/前面/)
  assert.doesNotMatch(text,/后面/)
})

test('speech and picture are requested together, the final words survive a pause, and a late tail cannot cross a seek',async t=>{
  const events=[],lines=[]
  let done=Promise.withResolvers(),captured=Promise.withResolvers()
  const audio={sample:async()=>{},stop:async()=>{},cues:()=>lines,flush:async({epoch})=>{
    events.push(['speech',epoch])
    await done.promise
    lines.push({from:.1,to:.45,text:'最后半句'})
  }}
  const frames={stop:async()=>{},sample:async({detail,fuse})=>{
    if(fuse){events.push(['visual',detail]);captured.resolve()}
    return {status:'waiting'}
  }}
  const {media,poll}=await fixture(t,{audio,frames})
  await poll(.3)
  const {anchor}=await media.context(false)
  await poll(.45,[],{paused:true})
  const question=media.context(true,{query:'刚才他说了什么？',anchor})
  await captured.promise
  assert.deepEqual(events,[['speech',0],['visual',false]])
  done.resolve()
  assert.match((await question).text,/最后半句/)
  await media.context(true,{query:'画面中的小字是什么？'})
  assert.deepEqual(events.slice(2),[['visual',true]])
  done=Promise.withResolvers()
  captured=Promise.withResolvers()
  const stale=media.context(true,{query:'这句台词是什么？'})
  await captured.promise
  await poll(10,[],{seekCount:1})
  done.resolve()
  assert.match((await stale).text,/位置已变化/)
})

test('a recent confirmed caption avoids waiting for a slower recognizer',async t=>{
  let flushes=0
  const audio={sample:async()=>{},stop:async()=>{},cues:()=>[],flush:async()=>{flushes++}}
  const {media,poll}=await fixture(t,{audio})
  await poll(.3,[{from:0,to:.25,text:'最后一句'}])
  const result=await media.context(true,{query:'他说了什么？',includeVisual:false})
  assert.match(result.text,/最后一句/)
  assert.equal(flushes,0)
})

test('a gap in an already played Bilibili segment can use local audio only with the listening option',async t=>{
  const url='https://www.bilibili.com/video/BV1bPno6bEvP/?p=2'
  for(const listen of [false,true]){
    const audio=listen?{sample:async()=>{},stop:async()=>{},cues:()=>[]}:undefined
    const {media,poll}=await fixture(t,{audio,url})
    await poll(.3)
    await poll(.6)
    let reads=0
    const fetchSegment=async(target,signal,options)=>{
      reads++
      assert.deepEqual(target,{bv:'BV1bPno6bEvP',p:2,from:0,to:.5})
      assert.deepEqual(options,{needAudio:true,needFrames:false})
      assert.equal(signal.aborted,false)
      return {cues:[{source:'asr',from:.1,to:.45,text:'补听到的内容'},{source:'asr',from:.3,to:.6,text:'超出边界'}]}
    }
    const args={chatId:'fixture',from:0,to:.5,includeVisual:false,fetchSegment}
    const result=await media.inspectSegment(args)
    assert.deepEqual(result.cues.map(c=>c.text),listen?['补听到的内容']:[])
    assert.equal(reads,Number(listen))
    await poll(1,[],{protected:true})
    await media.inspectSegment(args)
    await assert.rejects(()=>media.inspectSegment({...args,to:2}),/尚未完整播放/)
    assert.equal(reads,Number(listen))
  }
})

test('the live status distinguishes paused playback and actual transcript availability',()=>{
  const media={mode:'video',state:'active',time:80.7,title:'样片',paused:true}
  assert.equal(mediaStatusLabel(media),'已暂停 · 01:20 · 样片')
  assert.equal(mediaStatusLabel({...media,audioStatus:{state:'ready',hasSpeech:false}}),'已暂停 · 01:20 · 等待语音 · 样片')
  assert.match(mediaStatusLabel({...media,audioStatus:{state:'ready',hasSpeech:true}}),/已转写/)
  assert.match(mediaStatusLabel({...media,audioStatus:{state:'unavailable'}}),/声音不可用/)
  assert.equal(mediaStatusLabel({...media,mode:'reading'}),'正在共读 · 样片')
})
