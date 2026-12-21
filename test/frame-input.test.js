import test from 'node:test'
import assert from 'node:assert/strict'
import {promises as fs} from 'node:fs'
import path from 'node:path'
import {tmpdir} from 'node:os'
import {createRequire} from 'node:module'
import {Context} from '@deepseek-ai/cordis'
import LocalAttachments from '@deepseek-ai/dsh-attachment-local'
import {LlmRuntime} from '@deepseek-ai/dsh-llm'
import {DeepSeekAdapter,resolveAdapterOptions} from '@deepseek-ai/dsh-llm-deepseek'
import {attachFrameInput} from '../src/frame-input.js'
import {CompanionMedia} from '../src/media.js'
import {continuityOf} from '../src/continuity.js'
import {initialState} from '../src/vault.js'
import {MEMORY_DEFAULTS} from '../src/memory.js'
import {DotHost} from '../src/host.js'
import {randomUUID} from 'node:crypto'
import {LIVE_DEFAULTS} from '../src/live-settings.js'

const sharp=createRequire(import.meta.resolve('@deepseek-ai/dsh-attachment-local'))('sharp')
const jpeg=color=>sharp({create:{width:120,height:80,channels:3,background:color}}).jpeg().toBuffer()
async function fixture(t){
  const root=await fs.mkdtemp(path.join(tmpdir(),'orivii-frame-')),ctx=new Context()
  await ctx.plugin(LocalAttachments,{dshHome:root})
  const attachments=ctx.attachments
  let bridge
  await ctx.inject(['attachments'],child=>{bridge=attachFrameInput(child.attachments);return()=>bridge.dispose()})
  t.after(async()=>{bridge.dispose();await ctx.fiber.dispose();await fs.rm(root,{recursive:true,force:true})})
  return {root,ctx,attachments,bridge}
}

test('actual DSH prepared call and DeepSeek serializer receive frame bytes through the temporary bridge',async t=>{
  const {ctx,attachments,bridge}=await fixture(t),captured=[]
  const options=resolveAdapterOptions({baseURL:'https://synthetic.invalid',models:[{id:'deepseek-flash',inputModalities:['text','image'],contextWindow:128000}]})
  const adapter=new DeepSeekAdapter({options:()=>options,resolveAuth:async()=>({headers:{Authorization:'Bearer synthetic-only'}}),resolveUserId:()=> 'synthetic-user',resolveAttachments:()=>attachments,prepareExtensions:async()=>({fields:{},accept:async()=>{}})})
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if(String(url).includes('/files'))return new Response('{"error":{"message":"unsupported"}}',{status:404,headers:{'Content-Type':'application/json'}})
    captured.push(JSON.parse(init.body))
    return new Response('{"error":{"message":"synthetic endpoint reached"}}',{status:400,headers:{'Content-Type':'application/json'}})
  })
  await ctx.plugin(LlmRuntime)
  const unregister=ctx.llm.registerAdapter(['configured-provider'],adapter);t.after(unregister)
  const call=await ctx.llm.prepareCall({provider:'configured-provider',model:'deepseek-flash',maxTokens:768},undefined,(controls,model)=>{
    assert.ok(model.reasoning.efforts.some(effort=>effort.id==='off'))
    return {...controls,reasoningEffort:'off'}
  })
  assert.ok(call.inputModalities.includes('image'))
  await bridge.run(await jpeg('gold'),undefined,async image=>{
    for await(const _ of call.stream({...call.config,messages:[{role:'user',content:[{type:'text',text:'Describe this synthetic frame'},image]}]})){}
  })
  assert.equal(captured.length,1)
  assert.equal(captured[0].model,'deepseek-flash')
  assert.deepEqual(captured[0].thinking,{type:'disabled'})
  assert.equal(captured[0].output_config,undefined)
  const image=captured[0].messages.flatMap(m=>m.content).find(b=>b.type==='image')
  assert.equal(image.source.type,'base64');assert.ok(image.source.data.length>100)
  assert.equal((await sharp(Buffer.from(image.source.data,'base64')).metadata()).format,'jpeg')
})

test('request frames use actual DSH attachment reads without creating objects; normal attachments still work',async t=>{
  const {attachments,bridge}=await fixture(t),bytes=await jpeg('red')
  const stored=await attachments.saveImage({data:await jpeg('blue'),mediaType:'image/jpeg'})
  const normal=await attachments.readImage(stored),objectFiles=await fs.readdir(path.join(attachments.root,'objects'),{recursive:true})
  let ref
  await bridge.run(bytes,undefined,async image=>{
    ref=image.attachment
    assert.equal(attachments.imageHostPath(ref),undefined)
    assert.equal((await attachments.readImage(ref)).ref.attachmentId,ref.attachmentId)
    const version=await attachments.readImageRequest(structuredClone(ref),{width:30,height:20,maxBytes:10000})
    assert.equal(version.width,30);assert.equal(version.height,20)
    assert.equal((await sharp(version.data).metadata()).width,30)
    const route={width:120,height:80,maxImageBytes:10000,imageTargetBytes:8000}
    const current=await attachments.readImageRequest(structuredClone(ref),route)
    assert.equal(current.data,(await attachments.readImage(ref)).data,'reuse the admitted frame when no projection is needed')
    assert.equal((await attachments.readImageRequest(ref,{...route,width:30,height:20})).width,30)
    for(const bad of [{maxImageBytes:0},{imageTargetBytes:10001},{imageTargetBytes:-1},{width:NaN}]){
      await assert.rejects(async()=>attachments.readImageRequest(ref,{...route,...bad}),/Invalid frame projection/)
    }
    await assert.rejects(async()=>attachments.readImageRequest(ref,{...route,maxImageBytes:1,imageTargetBytes:1}))
    assert.deepEqual((await attachments.readImage(stored)).data,normal.data)
  })
  await assert.rejects(()=>attachments.readImage(ref))
  assert.deepEqual(await fs.readdir(path.join(attachments.root,'objects'),{recursive:true}),objectFiles)
  assert.deepEqual((await attachments.readImage(stored)).data,normal.data)
})

test('several user images share a request scope and disappear together when the request completes',async t=>{
  const {bridge,attachments}=await fixture(t),one=await jpeg('red'),two=await sharp({create:{width:120,height:80,channels:4,background:'#00ff00'}}).png().toBuffer()
  let refs
  await bridge.runMany([{bytes:one,mediaType:'image/jpeg'},{bytes:two,mediaType:'image/png'}],undefined,async images=>{
    assert.equal(images.length,2);refs=images.map(x=>x.attachment)
    for(const ref of refs){assert.ok((await attachments.readImage(ref)).data.length);assert.equal(attachments.imageHostPath(ref),undefined)}
    assert.notEqual(refs[0].attachmentId,refs[1].attachmentId)
  })
  for(const ref of refs)await assert.rejects(()=>attachments.readImage(ref))
})

test('an uploaded chat image reaches the current model through DSH and is released after the reply',async t=>{
  const {root,attachments,bridge}=await fixture(t);let ref,seen=false
  const services={extension:{createExtension:()=>null},frameInput:bridge,defaultModel:{currentSelection:()=>({provider:'fixture',model:'vision'})},llm:{async prepareCall(config){return {config,inputModalities:['text','image'],context:{contextWindow:128000},async *stream(options){
    const image=options.messages.flatMap(m=>m.content).find(b=>b.type==='image');assert.ok(image);ref=image.attachment
    assert.ok((await attachments.readImage(ref)).data.length);seen=true
    yield {type:'block-end',index:0,block:{type:'text',text:'这是一张合成测试图。'}};yield {type:'finish',reason:{kind:'stop'}}
  }}}}}
  const host=new DotHost(services,{pointer:path.join(root,'pointer.json')});t.after(()=>host.dispose())
  const opened=await host.command({action:'setup',workspace:path.join(root,'chat'),password:'synthetic-image-test',settings:{autoPermanent:false,autoProfile:false,autoLearn:false}});assert.equal(opened.ok,true)
  const token=opened.value.token,call=async(action,data={})=>{const r=await host.command({action,token,...data});assert.equal(r.ok,true,JSON.stringify(r));return r.value}
  const file=await host.engine.files.save('sample.jpg',await jpeg('blue'),'image/jpeg'),chat=await call('createChat'),job=await call('send',{chatId:chat.id,text:'看看附件',requestId:randomUUID(),attachments:[file.id]})
  await host.engine.jobs.get(job.id)?.promise
  assert.equal(seen,true);await assert.rejects(()=>attachments.readImage(ref))
  const snapshot=await call('snapshot',{chatId:chat.id});assert.equal(snapshot.jobs.at(-1).status,'done');assert.doesNotMatch(JSON.stringify(snapshot),/attachmentId|base64/)
})

test('a specified Bilibili clip opens in isolation and reaches the model without a registered watch tool',async t=>{
  const {root,attachments,bridge}=await fixture(t),bytes=await jpeg('purple'),bv='BV1bPno6bEvP'
  const url=`https://www.bilibili.com/video/${bv}/?p=2`
  let captured=0,first
  const browser={async runUserscript(target,script,options){
    captured++
    assert.equal(target,url);assert.equal(options.anonymous,true);assert.match(script,/"from":8,"to":12/)
    return {url,resultJson:JSON.stringify({frameStatus:'ready',frames:[{time:9.5,jpeg:`data:image/jpeg;base64,${bytes.toString('base64')}`} ]})}
  }}
  const services={browser,frameInput:bridge,extension:{createExtension:()=>null},defaultModel:{currentSelection:()=>({provider:'fixture',model:'vision'})},
    llm:{async prepareCall(config){return {config,inputModalities:['text','image'],context:{contextWindow:128000},async *stream(options){
      if(!options.purpose){
        first=options.messages.flatMap(message=>message.content)
        const image=first.find(block=>block.type==='image')
        assert.deepEqual((await attachments.readImage(image.attachment)).data,bytes)
      }
      yield {type:'block-end',index:0,block:{type:'text',text:options.purpose?'{}':'第二分 P 的指定片段有画面。'}}
      yield {type:'finish',reason:{kind:'stop'}}
    }}}}}
  const host=new DotHost(services,{pointer:path.join(root,'pointer.json')});t.after(()=>host.dispose())
  const opened=await host.command({action:'setup',workspace:path.join(root,'workspace'),password:'synthetic-clip-test',settings:{autoPermanent:false,autoProfile:false,autoLearn:false}})
  assert.equal(opened.ok,true)
  const command=async(action,args={})=>{const result=await host.command({action,token:opened.value.token,...args});assert.equal(result.ok,true,JSON.stringify(result));return result.value}
  const chat=await command('createChat'),job=await command('send',{chatId:chat.id,text:`你自己看 ${url} 00:08 到 00:12 这段画面`,requestId:randomUUID()})
  await host.engine.jobs.get(job.id)?.promise
  assert.equal(captured,1)
  assert.match(first.filter(block=>block.type==='text').map(block=>block.text).join('\n'),/"p":2.*"from":8,"to":12,"frameTimes":\[9.5\]/)
  assert.equal((await command('snapshot',{chatId:chat.id})).jobs.at(-1).status,'done')
  assert.equal((await host.engine.files.list()).total,0)
  await assert.rejects(()=>attachments.readImage(first.find(block=>block.type==='image').attachment))
})

test('video progress is UI-only while ordinary chat, explicit clips and article reading still work',async t=>{
  const {root,bridge}=await fixture(t)
  const player='https://www.bilibili.com/video/BV1bPno6bEvP/'
  const link='https://www.bilibili.com/video/BV1vv411G7rf/'
  const article='https://example.org/read'
  const bytes=await jpeg('green')
  const prompts=[],clips=[]
  let url,position=8,created=0
  const browser={
    status:async()=>({headless:false}),open:async target=>{url=target},
    evaluate:async()=>({url,resultJson:JSON.stringify(url===article?
      {url,title:'Article',paragraphs:['页面可见段落'],position:30}:
      {url,title:'仅播放器标题',time:position,paused:true,rate:1,cues:[{from:0,to:1,text:'仅播放器字幕'}]})}),
    async runUserscript(target){
      clips.push(target)
      return {url:target,resultJson:JSON.stringify({frameStatus:'ready',frames:[{time:9.5,jpeg:'data:image/jpeg;base64,'+bytes.toString('base64')}]})}
    },
  }
  const services={browser,frameInput:bridge,extension:{createExtension:()=>null},
    mediaOptions:{validate:async value=>new URL(value),createFrames:()=>{created++},createAudio:()=>{created++}},
    defaultModel:{currentSelection:()=>({provider:'fixture',model:'vision'})},
    llm:{async prepareCall(config,_signal,configure){
      return {config,inputModalities:['text','image'],context:{contextWindow:128000},async *stream(options){
        if(!options.purpose)prompts.push({blocks:options.messages.flatMap(m=>m.content),system:options.system,tools:options.tools,configure})
        yield {type:'block-end',index:0,block:{type:'text',text:options.purpose?'{}':'文字回复。'}}
        yield {type:'finish',reason:{kind:'stop'}}
      }}
    }}}
  const host=new DotHost(services,{pointer:path.join(root,'pointer.json')});t.after(()=>host.dispose())
  const opened=await host.command({action:'setup',workspace:path.join(root,'workspace'),password:'synthetic-paused-playback',settings:{autoPermanent:false,autoProfile:false,autoLearn:false}})
  assert.equal(opened.ok,true)
  const call=async(action,args={})=>{const r=await host.command({action,token:opened.value.token,...args});assert.equal(r.ok,true,JSON.stringify(r));return r.value}
  const {id:chatId}=await call('createChat')
  const send=async text=>{
    const job=await call('send',{chatId,text,requestId:randomUUID()})
    await host.engine.jobs.get(job.id)?.promise
    assert.equal((await call('snapshot',{chatId})).jobs.at(-1).status,'done')
    return prompts.at(-1)
  }
  await host.vault.transaction(s=>{
    s.catalog.liveSettings={mediaEnabled:true,commentary:true}
    continuityOf(s).activity={mode:'video',state:'active',url:player,title:'残留活动标题'}
  })
  const status=await call('mediaStart',{chatId,url:player,mode:'video',listen:true})
  assert.equal(status.progressOnly,true)
  assert.equal(status.audioStatus.state,'disabled')
  position=11;await host.media.sample(true)
  assert.equal((await call('mediaStatus')).time,11)
  assert.equal(await host.media.context(true,{chatId}),null)
  await assert.rejects(()=>host.media.inspectSegment({chatId,from:1,to:3}),/没有正在陪看/)
  for(const message of ['今天聊点什么？','刚才画面里说了什么？','看 00:05 到 00:10 的画面']){
    const p=await send(message)
    assert.equal(p.configure,undefined)
    assert.ok(!p.tools.some(t=>t.name==='observe_current_media'))
    assert.ok(p.tools.some(t=>t.name==='inspect_bilibili_segment'))
    assert.ok(!p.blocks.some(b=>b.type==='image'))
    assert.doesNotMatch(JSON.stringify(p),/仅播放器|残留活动标题|BV1bPno6bEvP|陪看观察资料|observe_current_media/)
  }
  assert.deepEqual(clips,[])
  assert.equal(created,0)
  const clip=await send('看 '+link+' 00:08 到 00:12 这段画面')
  assert.ok(clip.blocks.some(b=>b.type==='image'))
  assert.equal(clips.length,1);assert.match(clips[0],/BV1vv411G7rf/)
  assert.equal((await call('mediaStatus')).time,11)
  await call('mediaStart',{chatId,url:article,mode:'reading'})
  const read=await send('这段文章说的是什么？')
  assert.match(JSON.stringify(read.blocks),/页面可见段落/)
  const tool=read.tools.find(t=>t.name==='observe_current_media')
  assert.ok(tool);assert.deepEqual(tool.parameters.properties,{})
  await call('mediaStop')
})

test('a playback question sends local speech and fused footage in the first dialogue request',async t=>{
  const {root,attachments,bridge}=await fixture(t),bytes=await jpeg('orange'),url='https://example.org/video'
  let now=1000,position=0,seekCount=0,frameReads=0,stopped=false,ref
  const player=()=>({url,title:'Synthetic playback',source:'fixture',time:position,paused:false,rate:1,cues:[],seekCount})
  const browser={status:async()=>({headless:false}),open:async()=>{},evaluate:async()=>({url,resultJson:JSON.stringify(player())}),sessionState:()=>({}),closePage:async()=>{}}
  const mediaFrames={async sample({fuse,time}){if(!fuse)return {status:'ready'};frameReads++;return {status:'ready',mode:'fused',frames:[{bytes,mediaType:'image/jpeg'}],timestamps:[time-.2,time]}} ,async stop(){}}
  const audio={status:{state:'ready'},async sample(){},cues:({epoch})=>epoch===0?[{from:.1,to:.3,text:'船快到岸了',source:'playback-asr'}]:[],async stop(){stopped=true}}
  const prompts=[];let reasoningEfforts=[{id:'high'},{id:'low'},{id:'off'}]
  const services={browser,frameInput:bridge,extension:{createExtension:()=>null},defaultModel:{currentSelection:()=>({provider:'fixture',model:'vision'})},llm:{async prepareCall(config,_signal,configure){
    const controls=configure?.({maxTokens:config.maxTokens},{reasoning:{efforts:reasoningEfforts}})
    return {config:{reasoningEffort:'high',...config,...controls},inputModalities:['text','image'],context:{contextWindow:128000},async *stream(options){
    if(options.purpose){yield {type:'block-end',index:0,block:{type:'text',text:'{}'}};yield {type:'finish',reason:{kind:'stop'}};return}
    const blocks=options.messages.flatMap(m=>m.content),text=blocks.filter(b=>b.type==='text').map(b=>b.text).join('\n'),image=blocks.find(b=>b.type==='image')
    prompts.push({text,image:Boolean(image),tool:options.tools.some(tool=>tool.name==='observe_current_media'),toolCount:options.tools.length,reasoning:options.reasoningEffort,maxTokens:options.maxTokens,messages:options.messages.length})
    if(image){ref=image.attachment;assert.ok((await attachments.readImage(ref)).data.length)}
    yield {type:'block-end',index:0,block:{type:'text',text:'船就快到岸了。'}};yield {type:'finish',reason:{kind:'stop'}}
  }}}}}
  const host=new DotHost(services,{pointer:path.join(root,'pointer.json')});t.after(()=>host.dispose())
  const opened=await host.command({action:'setup',workspace:path.join(root,'workspace'),password:'synthetic-playback',settings:{autoPermanent:false,autoProfile:false,autoLearn:false}});assert.equal(opened.ok,true)
  const token=opened.value.token,call=async(action,args={})=>{const result=await host.command({action,token,...args});assert.equal(result.ok,true,JSON.stringify(result));return result.value}
  const chat=await call('createChat'),other=await call('createChat')
  await host.vault.transaction(state=>{state.catalog.liveSettings={mediaEnabled:true}})
  const media=host.media;Object.assign(media,{liveVideoQA:true,validate:async value=>new URL(value),now:()=>now,createFrames:()=>mediaFrames,createAudio:()=>audio})
  await call('mediaStart',{chatId:chat.id,url,mode:'video',listen:true})
  now+=600;position=.6;await media.sample()
  const question=await call('send',{chatId:chat.id,text:'刚才画面里说了什么？',requestId:randomUUID()})
  await host.engine.jobs.get(question.id)?.promise
  assert.equal(prompts.length,1);assert.equal(frameReads,1)
  assert.match(prompts[0].text,/船快到岸了/);assert.match(prompts[0].text,/"source":"asr"/);assert.equal(prompts[0].image,true)
  assert.equal(prompts[0].toolCount,0);assert.equal(prompts[0].reasoning,'off');assert.equal(prompts[0].maxTokens,768);assert.equal(prompts[0].messages,1)
  await assert.rejects(()=>attachments.readImage(ref))
  const snapshot=await call('snapshot',{chatId:chat.id});assert.equal(snapshot.jobs.at(-1).status,'done');assert.doesNotMatch(JSON.stringify(snapshot),/attachmentId|base64|frameTimes/)
  const recap=await call('send',{chatId:chat.id,text:'总结一下前面这段视频讲了什么，再解释原因。',requestId:randomUUID()})
  await host.engine.jobs.get(recap.id)?.promise
  assert.equal(prompts.length,2);assert.equal(prompts[1].tool,true);assert.equal(prompts[1].reasoning,'high');assert.ok(prompts[1].messages>1)
  reasoningEfforts=[{id:'high'},{id:'low'}]
  const fallback=await call('send',{chatId:chat.id,text:'现在画面里是什么？',requestId:randomUUID()})
  await host.engine.jobs.get(fallback.id)?.promise
  assert.equal(prompts.length,3);assert.equal(prompts[2].toolCount,0);assert.equal(prompts[2].reasoning,'high');assert.equal(prompts[2].maxTokens,8192)
  const old=(await media.context(false,{chatId:chat.id})).anchor
  seekCount++;position=18;now+=300;await media.sample()
  const late=await media.context(true,{chatId:chat.id,anchor:old})
  assert.match(late.text,/位置已变化/);assert.equal(late.frames,undefined)
  const outside=await call('send',{chatId:other.id,text:'刚才画面里说了什么？',requestId:randomUUID()})
  await host.engine.jobs.get(outside.id)?.promise
  assert.equal(prompts.length,4);assert.doesNotMatch(prompts[3].text,/船快到岸了|陪看观察资料/);assert.equal(prompts[3].image,false);assert.equal(prompts[3].tool,false);assert.equal(prompts[3].reasoning,'high')
  await call('mediaStop');assert.equal(stopped,true)
})

test('an explicit playback range attaches only its own visual and timed speech evidence',async t=>{
  const {root,attachments,bridge}=await fixture(t),url='https://example.org/video'
  const targetImage=await jpeg('red'),currentImage=await jpeg('blue')
  let now=1000,position=20,seekCount=0,currentReads=0,rangeReads=0,badTimestamps=false,delayedCapture,modelRequestsRange=false
  const player=()=>({url,title:'Timed playback fixture',source:'fixture',time:position,duration:90,paused:true,rate:1,cues:[],seekCount})
  const browser={status:async()=>({headless:false}),open:async()=>{},evaluate:async()=>({url,resultJson:JSON.stringify(player())}),sessionState:()=>({}),closePage:async()=>{}}
  const frames={async sample({fuse,time,range}){
    if(!fuse)return {status:'ready'}
    if(!range){currentReads++;return {status:'ready',frames:[{bytes:currentImage,mediaType:'image/jpeg'}],timestamps:[time]}}
    rangeReads++
    assert.deepEqual(range,{from:5,to:10})
    if(delayedCapture){delayedCapture.started.resolve();await delayedCapture.resume.promise}
    return {status:'ready',mode:'fused',frames:[{bytes:badTimestamps?currentImage:targetImage,mediaType:'image/jpeg'}],timestamps:badTimestamps?[7,10.25]:[5,7.5,10]}
  },async stop(){}}
  const prompts=[]
  const services={browser,frameInput:bridge,extension:{createExtension:()=>null},defaultModel:{currentSelection:()=>({provider:'fixture',model:'vision'})},llm:{async prepareCall(config){
    return {config,inputModalities:['text','image'],context:{contextWindow:128000},async *stream(options){
      if(options.purpose){yield {type:'block-end',index:0,block:{type:'text',text:'{}'}};yield {type:'finish',reason:{kind:'stop'}};return}
      const blocks=options.messages.flatMap(message=>message.content)
      const images=await Promise.all(blocks.filter(block=>block.type==='image').map(async block=>({ref:block.attachment,bytes:(await attachments.readImage(block.attachment)).data})))
      prompts.push({text:blocks.filter(block=>block.type==='text').map(block=>block.text).join('\n'),images})
      if(modelRequestsRange){
        modelRequestsRange=false
        const tool=options.tools.find(candidate=>candidate.name==='observe_current_media')
        assert.ok(tool?.parameters.properties.from);assert.ok(tool.parameters.properties.to)
        yield {type:'block-end',index:0,block:{type:'tool-call',id:'inspect-precise-range',name:tool.name,arguments:JSON.stringify({from:5,to:10})}}
        yield {type:'finish',reason:{kind:'stop'}}
        return
      }
      yield {type:'block-end',index:0,block:{type:'text',text:'我已按指定区间核对。'}}
      yield {type:'finish',reason:{kind:'stop'}}
    }}
  }}}
  const host=new DotHost(services,{pointer:path.join(root,'pointer.json')});t.after(()=>host.dispose())
  const opened=await host.command({action:'setup',workspace:path.join(root,'workspace'),password:'timed-playback-fixture',settings:{autoPermanent:false,autoProfile:false,autoLearn:false}});assert.equal(opened.ok,true)
  const token=opened.value.token,call=async(action,args={})=>{const result=await host.command({action,token,...args});assert.equal(result.ok,true,JSON.stringify(result));return result.value}
  const chat=await call('createChat')
  await host.vault.transaction(state=>{state.catalog.liveSettings={mediaEnabled:true}})
  const media=host.media;Object.assign(media,{liveVideoQA:true,validate:async value=>new URL(value),now:()=>now,createFrames:()=>frames})
  await call('mediaStart',{chatId:chat.id,url,mode:'video'})
  const watched=[[0,12],[18,20]]
  media.active.watched=watched
  media.active.playbackContext.add([
    {from:4.5,to:5.5,text:'越过片段起点的台词',source:'subtitle'},
    {from:5.5,to:6.5,text:'指定范围里的字幕',source:'subtitle'},
    {from:7,to:8,text:'指定范围里的转写',source:'asr'},
    {from:9.5,to:10.5,text:'越过片段末尾的台词',source:'subtitle'},
    {from:13,to:14,text:'跳过的台词',source:'subtitle'},
    {from:18,to:19,text:'播放头附近的台词',source:'subtitle'},
  ],{position,watched})

  const send=async text=>{
    const job=await call('send',{chatId:chat.id,text,requestId:randomUUID()})
    await host.engine.jobs.get(job.id)?.promise
    assert.equal((await call('snapshot',{chatId:chat.id})).jobs.at(-1).status,'done')
  }
  await send('看 00:05 到 00:10 这段画面')
  assert.equal(prompts.length,1)
  assert.equal(rangeReads,1);assert.equal(currentReads,0)
  assert.match(prompts[0].text,/指定范围里的字幕/);assert.match(prompts[0].text,/指定范围里的转写/)
  assert.doesNotMatch(prompts[0].text,/越过片段|跳过的台词|播放头附近/)
  assert.match(prompts[0].text,/"frameTimes"\s*:\s*\[5,\s*7\.5,\s*10\]/)
  assert.equal(prompts[0].images.length,1)
  const {ref,bytes}=prompts[0].images[0]
  const [red,,blue]=await sharp(bytes).extract({left:0,top:0,width:1,height:1}).raw().toBuffer()
  assert.ok(red>240&&blue<20)
  await assert.rejects(()=>attachments.readImage(ref))

  badTimestamps=true
  await send('再看一下 00:05 至 00:10 的画面')
  assert.equal(prompts.length,2)
  assert.equal(rangeReads,2);assert.equal(currentReads,0)
  assert.equal(prompts[1].images.length,0)
  assert.match(prompts[1].text,/指定范围里的字幕/);assert.doesNotMatch(prompts[1].text,/播放头附近/)
  await assert.rejects(()=>media.inspectSegment({chatId:chat.id,from:10,to:19,includeVisual:true}))
  await assert.rejects(()=>media.inspectSegment({chatId:chat.id,from:20,to:24,includeVisual:true}))
  assert.equal(rangeReads,2);assert.equal(currentReads,0)

  badTimestamps=false
  modelRequestsRange=true
  await send('帮我核对那笔记录')
  assert.equal(prompts.length,4)
  assert.equal(rangeReads,3);assert.equal(currentReads,0)
  assert.equal(prompts[2].images.length,0);assert.equal(prompts[3].images.length,1)
  assert.match(prompts[3].text,/指定范围里的字幕/);assert.doesNotMatch(prompts[3].text,/播放头附近/)

  delayedCapture={started:Promise.withResolvers(),resume:Promise.withResolvers()}
  const inspection=media.inspectSegment({chatId:chat.id,from:5,to:10,includeVisual:true}).then(result=>({result}),error=>({error}))
  const didStart=await Promise.race([delayedCapture.started.promise.then(()=>true),inspection.then(()=>false)])
  assert.equal(didStart,true)
  try{seekCount++;position=31;now+=300;await media.sample()}finally{delayedCapture.resume.resolve()}
  const stale=await inspection
  if(stale.error)assert.match(stale.error.message,/位置|变化|过期|失效/)
  else assert.equal(stale.result?.frames?.length??0,0)
  assert.equal(currentReads,0)
  await call('mediaStop')
})

test('concurrent request scopes cannot borrow each other frames; abort and disposal release access',async t=>{
  const {attachments,bridge}=await fixture(t),first=await jpeg('red'),second=await jpeg('green')
  let a,b,readyA,readyB,release
  const gate=new Promise(r=>{release=r}),aReady=new Promise(r=>{readyA=r}),bReady=new Promise(r=>{readyB=r})
  const one=bridge.run(first,undefined,async image=>{a=image.attachment;readyA();await bReady;await assert.rejects(()=>attachments.readImage(b));await gate;assert.equal((await attachments.readImage(a)).ref.attachmentId,a.attachmentId)})
  const two=bridge.run(second,undefined,async image=>{b=image.attachment;readyB();await aReady;await assert.rejects(()=>attachments.readImage(a));release()})
  await Promise.all([one,two])
  const controller=new AbortController()
  await bridge.run(first,controller.signal,async image=>{controller.abort();assert.throws(()=>attachments.readImage(image.attachment),/abort/i)})
  let finish,late
  await bridge.run(first,undefined,async image=>{late=new Promise(r=>{finish=r}).then(()=>attachments.readImage(image.attachment))})
  finish();await assert.rejects(late,/lease has ended/)
  bridge.dispose();await assert.rejects(()=>bridge.run(first,undefined,()=>{}),/unavailable/)
  assert.equal(Object.hasOwn(attachments,'readImage'),false,'disposing the bridge restores the original service method')
})

test('media routes frames through the current multimodal chat model with no speech key or durable frame',async t=>{
  const {root,attachments,bridge}=await fixture(t),bytes=await jpeg('orange'),stored=[]
  const state=initialState({...MEMORY_DEFAULTS}),url='https://example.org/video'
  const player={url,title:'Synthetic video',source:'movie',time:12,rate:1,paused:true}
  let screenshot,requests=0,selected='deepseek-flash',fail=false,release
  const vault={read:async()=>state,transaction:async fn=>fn(state)}
  const engine={async prepare(){return {config:{provider:'configured-dsh-provider',model:selected,maxTokens:1024},inputModalities:['text','image'],async *stream(options){
    requests++;assert.equal(options.provider,'configured-dsh-provider');assert.equal(options.model,selected)
    assert.match(options.system,/不推测后续剧情/)
    assert.equal(options.messages.length,1)
    const image=options.messages[0].content.find(b=>b.type==='image')
    assert.ok(image);assert.equal(attachments.imageHostPath(image.attachment),undefined)
    assert.ok((await attachments.readImageRequest(image.attachment,{width:120,height:80,maxBytes:100000})).data.length)
    if(fail)throw Error('synthetic provider failure')
    if(release)await release
    yield {type:'text-delta',index:0,text:'{"caption":"橙色画面","importance":0.4,"emotions":{"curiosity":0.2}}'}
    yield {type:'finish',reason:{kind:'stop'}}
  }}},isForegroundBusy:()=>false}
  const browser={screenshot:async({filename})=>{screenshot=path.join(root,filename);await fs.writeFile(screenshot,bytes);return {path:screenshot}},evaluate:async()=>({url,resultJson:JSON.stringify(player)}),pageStamp:()=>({url,generation:1})}
  const media=new CompanionMedia({vault,services:{browser,frameInput:bridge},engine,key:()=>'',fetcher:()=>{throw Error('Bailian must not be used')}})
  const a={id:'activity',origin:new URL(url).origin,session:'synthetic',mode:'video',last:player,watched:[[10,12]],controller:new AbortController()}
  media.active=a;media.storeObservation=async(_a,o)=>stored.push(o)
  const o={id:'source',position:12,text:'已观看字幕'}
  await media.describeFrame(a,player,o,LIVE_DEFAULTS)
  assert.equal(requests,1);assert.equal(a.visionAvailable,true);assert.equal(stored[0].perception,'frame')
  assert.equal(stored[0].caption,'橙色画面');assert.doesNotMatch(JSON.stringify(stored),/attachmentId|base64/)
  await assert.rejects(()=>fs.access(screenshot))
  // An unsuccessful frame is retryable; changing the dialog model is honored.
  a.lastFrameHash=null;fail=true
  await media.describeFrame(a,player,o,LIVE_DEFAULTS)
  assert.equal(a.visionAvailable,false);assert.equal(a.lastFrameHash,null)
  fail=false;selected='another-vision-model'
  await media.describeFrame(a,player,o,LIVE_DEFAULTS)
  assert.equal(requests,3);assert.equal(a.visionAvailable,true)
  // A model response arriving after activity cancellation cannot become memory.
  a.lastFrameHash=null;let done;release=new Promise(r=>{done=r})
  const pending=media.describeFrame(a,player,o,LIVE_DEFAULTS)
  while(requests<4)await new Promise(r=>setTimeout(r,5))
  const before=stored.length;a.controller.abort();media.active=null;done();await pending
  assert.equal(stored.length,before);await assert.rejects(()=>fs.access(screenshot))
})

test('text-only models stay on subtitles without an external fallback in this release',async()=>{
  const state=initialState({...MEMORY_DEFAULTS}),engine={prepare:async()=>({config:{model:'text-only'},inputModalities:['text']})}
  const media=new CompanionMedia({vault:{read:async()=>state},services:{},engine,key:()=>''})
  assert.equal((await media.visionStatus(LIVE_DEFAULTS)).mode,'subtitles')
  assert.equal((await media.visionStatus({...LIVE_DEFAULTS,visionModel:'qwen-vl'})).mode,'subtitles')
  media.key=()=> 'synthetic-key'
  assert.equal((await media.visionStatus({...LIVE_DEFAULTS,visionModel:'qwen-vl'})).mode,'subtitles')
  engine.prepare=async()=>({config:{model:'vision-model'},inputModalities:['text','image']});media.services.frameInput={}
  assert.equal((await media.visionStatus({...LIVE_DEFAULTS,visionModel:'qwen-vl'})).mode,'chat')
})
