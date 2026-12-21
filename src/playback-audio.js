import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {promises as fs} from 'node:fs'
import {availableParallelism,homedir} from 'node:os'
import path from 'node:path'
import {createInterface} from 'node:readline'

const SAMPLE_RATE=16000, PCM_BYTES_PER_SECOND=SAMPLE_RATE*2
const CAPTURE_LIMIT=2*PCM_BYTES_PER_SECOND, TRANSCRIPT_SECONDS=1800
const TRANSCRIBE_START=1.125*PCM_BYTES_PER_SECOND, TRANSCRIBE_HOP=.8*PCM_BYTES_PER_SECOND
const TRANSCRIBE_OVERLAP=.45*PCM_BYTES_PER_SECOND, TRANSCRIBE_MAX=2.75*PCM_BYTES_PER_SECOND

// Capture only the already-rendered audio track of the same visible media as
// the player observer. The zero-gain destination keeps processing without
// mixing the captured track back into the user's audio output.
function capturePlayback({key,origin,url,source,epoch,stop=false,drain=false}){
  const prior=window[key]
  if(stop||location.origin!==origin||location.href!==url){
    prior?.close()
    return {state:stop?'stopped':'moved'}
  }
  const video=[...document.querySelectorAll('video')].find(element=>{
    const rect=element.getBoundingClientRect()
    return rect.width>0&&rect.height>0&&rect.bottom>0&&rect.top<innerHeight
  })
  if(!video||video.currentSrc.split('?')[0].slice(0,400)!==source){
    prior?.close()
    return {state:'moved'}
  }
  if(video.mediaKeys){
    prior?.close()
    return {state:'protected'}
  }
  if(prior&&(prior.video!==video||prior.source!==source||prior.url!==url||prior.epoch!==epoch))prior.close()
  let tap=window[key]
  if(!tap){
    if(video.ended)return {state:'ended'}
    if(video.paused||video.seeking||video.readyState<2)return {state:'waiting'}
    if(!video.captureStream||!window.AudioContext)return {state:'unsupported'}
    let stream,audio,input,processor,output
    try{
      stream=video.captureStream()
      const track=stream.getAudioTracks()[0]
      if(!track){
        stream.getTracks().forEach(item=>item.stop())
        return {state:'no-track'}
      }
      for(const other of stream.getTracks())if(other!==track)other.stop()
      audio=new AudioContext()
      input=audio.createMediaStreamSource(new MediaStream([track]))
      processor=audio.createScriptProcessor(2048,1,1)
      output=audio.createGain()
      output.gain.value=0

      const reset=()=>{tap.chunks=[];tap.sampleCount=0}
      const close=()=>{
        clearTimeout(tap.expiry)
        processor.onaudioprocess=null
        input.disconnect()
        processor.disconnect()
        output.disconnect()
        track.stop()
        video.removeEventListener('seeking',reset)
        video.removeEventListener('ratechange',reset)
        video.removeEventListener('encrypted',close)
        if(audio.state!=='closed')audio.close().catch(()=>{})
        if(window[key]===tap)delete window[key]
      }
      tap={video,source,url,epoch,chunks:[],sampleCount:0,close,audio,track}
      window[key]=tap
      video.addEventListener('seeking',reset)
      video.addEventListener('ratechange',reset)
      video.addEventListener('encrypted',close,{once:true})
      processor.onaudioprocess=event=>{
        if(window[key]!==tap)return
        if(location.origin!==origin||location.href!==url||video.currentSrc.split('?')[0].slice(0,400)!==source||video.mediaKeys||!video.isConnected){close();return}
        if(video.paused||video.seeking||video.readyState<2||track.muted||track.readyState!=='live')return
        const pcm=event.inputBuffer.getChannelData(0),ratio=audio.sampleRate/16000
        const data=new Int16Array(Math.floor(pcm.length/ratio))
        let energy=0
        for(let i=0;i<data.length;i++){
          const start=Math.floor(i*ratio),end=Math.max(start+1,Math.floor((i+1)*ratio))
          let sum=0
          for(let j=start;j<end;j++)sum+=pcm[j]
          const sample=Math.max(-1,Math.min(1,sum/(end-start)))
          data[i]=Math.trunc(sample*(sample<0?32768:32767))
          energy+=sample*sample
        }
        const to=video.currentTime,rate=video.playbackRate,from=Math.max(0,to-pcm.length/audio.sampleRate*rate)
        tap.chunks.push({from,to,rate,data,energy})
        tap.sampleCount+=data.length
        while(tap.sampleCount>32000)tap.sampleCount-=tap.chunks.shift().data.length
      }
      input.connect(processor)
      processor.connect(output)
      output.connect(audio.destination)
    }catch{
      if(tap)tap.close()
      else{
        stream?.getTracks().forEach(track=>track.stop())
        if(audio&&audio.state!=='closed')audio.close().catch(()=>{})
      }
      return {state:'unsupported'}
    }
  }
  clearTimeout(tap.expiry)
  tap.expiry=setTimeout(tap.close,4500)
  if(tap.audio.state==='suspended'){
    if(!tap.resuming)tap.resuming=tap.audio.resume().catch(()=>{}).finally(()=>{tap.resuming=null})
    return {state:'needs-play'}
  }
  // On natural EOF Chromium ends the track before the next polling cycle.
  // Drain the last rendered samples before releasing the capture graph.
  if(tap.track.readyState!=='live'&&!video.ended){tap.close();return {state:'no-track'}}
  const chunks=tap.chunks
  if(video.ended){tap.close();if(!chunks.length)return {state:'ended'}}
  if(!chunks.length)return {state:'listening'}
  const count=tap.sampleCount
  if(count<8000&&!video.paused&&!video.ended&&!drain)return {state:'listening',buffered:true}
  tap.chunks=[]
  tap.sampleCount=0
  const from=chunks[0].from,to=chunks.at(-1).to,rate=chunks.at(-1).rate
  const energy=chunks.reduce((total,chunk)=>total+chunk.energy,0)
  if(Math.sqrt(energy/count)<.0008)return {state:'silence',from,to}
  const bytes=new Uint8Array(count*2),values=new DataView(bytes.buffer)
  let offset=0
  for(const {data} of chunks)for(const sample of data){values.setInt16(offset,sample,true);offset+=2}
  let binary=''
  for(let start=0;start<bytes.length;start+=8192)binary+=String.fromCharCode(...bytes.subarray(start,start+8192))
  return {state:'audio',from,to,rate,position:video.currentTime,data:btoa(binary),ended:video.ended}
}

export function playbackAudioScript(options){
  return '('+capturePlayback.toString()+')('+JSON.stringify(options)+')'
}

const ASR_PROGRAM=`
import base64, json, sys
import numpy as np
from faster_whisper import WhisperModel

model = WhisperModel(sys.argv[1], device="cpu", compute_type="int8",
                     cpu_threads=int(sys.argv[2]), local_files_only=True)
print('{"ready":true}', flush=True)
language, probes, misses = None, 0, 0
for line in sys.stdin:
    try:
        audio = np.frombuffer(base64.b64decode(line), dtype='<i2').astype(np.float32) / 32768
        probe = language is None or probes >= 12 or misses >= 2
        segments, info = model.transcribe(audio, language=None if probe else language,
            beam_size=1, temperature=0, condition_on_previous_text=False,
            vad_filter=False, max_new_tokens=48 if len(audio) <= 48000 else 192,
            log_prob_threshold=-1.2)
        result = [{"start": s.start, "end": s.end, "text": s.text}
                  for s in segments if s.no_speech_prob < 0.55 and s.avg_logprob > -1.2]
        probes = 0 if probe else probes + 1
        misses = 0 if result else misses + 1
        if probe and result and info.language_probability >= 0.75:
            language = info.language
        print(json.dumps({"segments": result}), flush=True)
    except Exception:
        print('{"failed":true}', flush=True)
`

async function isFile(file){try{return (await fs.stat(file)).isFile()}catch{return false}}
async function localAsrPaths(env=process.env){
  const deps=env.BILI_WATCH_DEPS||path.join(env.DSH_HOME||path.join(homedir(),'.dsh'),'bili-watch','deps')
  const python=env.ORIVII_MEDIA_ASR_PYTHON||path.join(deps,'.venv-asr',...(process.platform==='win32'?['Scripts','python.exe']:['bin','python']))
  if(!path.isAbsolute(python)||!await isFile(python))return null
  if(env.ORIVII_MEDIA_ASR_MODEL){
    const model=env.ORIVII_MEDIA_ASR_MODEL
    return path.isAbsolute(model)&&await isFile(path.join(model,'model.bin'))?{python,model}:null
  }
  for(const name of ['tiny','base','small','medium','large-v3-turbo','large-v3']){
    const root=path.join(deps,'.hf-home','hub','models--Systran--faster-whisper-'+name,'snapshots')
    const snapshots=await fs.readdir(root).catch(()=>[])
    for(const snapshot of snapshots.sort()){
      const model=path.join(root,snapshot)
      if(await isFile(path.join(model,'model.bin'))&&await isFile(path.join(model,'config.json')))return {python,model}
    }
  }
  return null
}

// One model per activity. No raw audio file, credential, network fetch, or
// model download is needed by the local playback worker.
export class LocalPlaybackTranscriber {
  constructor({spawnWorker=spawn,findPaths=localAsrPaths}={}){
    this.spawnWorker=spawnWorker
    this.findPaths=findPaths
  }
  async open(signal){
    const paths=await this.findPaths()
    signal.throwIfAborted()
    if(!paths)throw new Error('local-asr-missing')
    const threads=String(Math.min(availableParallelism(),4))
    const environment=Object.fromEntries(Object.entries(process.env).filter(([name])=>
      /^(?:path|systemroot|systemdrive|windir|temp|tmp|tmpdir|lang|lc_.+)$/i.test(name)))
    const child=this.spawnWorker(paths.python,['-u','-c',ASR_PROGRAM,paths.model,threads],{
      windowsHide:true,stdio:['pipe','pipe','ignore'],
      env:{...environment,PYTHONUTF8:'1',HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',HF_HUB_DISABLE_TELEMETRY:'1',OMP_NUM_THREADS:threads},
    })
    this.child=child
    const lines=createInterface({input:child.stdout,crlfDelay:Infinity})
    const fail=()=>{
      if(this.child!==child)return
      this.stop()
    }
    child.on('error',fail)
    child.on('exit',fail)
    child.stdin.on('error',fail)
    lines.on('error',fail)
    lines.on('line',line=>{
      if(this.child!==child||!this.request)return
      try{
        if(line.length>18000)throw new Error()
        this.request.resolve(JSON.parse(line))
      }catch{fail()}
    })
    const response=await this.wait(20000,signal)
    if(!response.ready){fail();throw new Error('local-asr-failed')}
  }
  wait(milliseconds,signal){
    return new Promise((resolve,reject)=>{
      const settle=(value,error)=>{
        clearTimeout(timer)
        signal.removeEventListener('abort',abort)
        this.request=null
        if(error)reject(error)
        else resolve(value)
      }
      const abort=()=>this.stop()
      const timer=setTimeout(abort,milliseconds)
      this.request={resolve:value=>settle(value),reject:error=>settle(undefined,error)}
      signal.addEventListener('abort',abort,{once:true})
      if(signal.aborted)abort()
    })
  }
  prepare({signal}){
    if(this.initializing)return this.initializing
    if(this.child)return Promise.resolve()
    this.initializing=this.open(signal).finally(()=>{this.initializing=null})
    return this.initializing
  }
  async transcribe(pcm,{signal}){
    signal.throwIfAborted()
    await this.prepare({signal})
    signal.throwIfAborted()
    if(!this.child||this.request)throw new Error('local-asr-failed')
    const response=this.wait(10000,signal)
    this.child.stdin.write(pcm.toString('base64')+'\n')
    const value=await response
    if(!Array.isArray(value.segments))throw new Error('local-asr-failed')
    return value.segments
  }
  stop(){
    const child=this.child
    this.child=null
    this.request?.reject(new Error('local-asr-stopped'))
    child?.kill()
  }
}

const messages={
  'needs-play':'播放后启用音轨识别。若浏览器阻止音频处理，请在陪看窗口点击播放。',
  'protected':'播放器的受保护音轨不可读取。',
  'no-track':'当前播放器尚未提供可读取的音轨。',
  'unsupported':'当前播放器或浏览器无法捕获播放音轨。',
  'local-asr-missing':'需在 Orivii 宿主安装 BiliWatch 的本地转写环境及模型。',
  'local-asr-failed':'本地音轨识别暂不可用，请检查 BiliWatch 转写环境。',
  'browser-error':'浏览器未能读取播放音轨。',
}

function readPacket(result,options){
  if(result.url!==options.url||result.truncated||result.resultJson?.length>100000)return null
  const value=JSON.parse(result.resultJson)
  if(value.state!=='audio')return value
  const {from,to,rate,position,data}=value
  if(!Number.isFinite(from)||!Number.isFinite(to)||!Number.isFinite(rate)||!Number.isFinite(position)||from<0||to<=from||rate<=0||rate>16||
     to-from>2.4*rate||to>position+.04||Math.abs(position-options.time)>Math.max(.5,1.5*rate)||
     typeof data!=='string'||data.length>Math.ceil(CAPTURE_LIMIT/3)*4||!/^[A-Za-z0-9+/]+={0,2}$/.test(data))return null
  const pcm=Buffer.from(data,'base64')
  if(!pcm.length||pcm.length%2||pcm.length>CAPTURE_LIMIT)return null
  return {state:'audio',from,to,rate,pcm,ended:value.ended===true}
}

function contiguous(left,right){
  return left&&left.rate===right.rate&&Math.abs(left.to-right.from)<=.18*right.rate
}

function audioTail(packet,length){
  if(packet.pcm.length<=length)return packet
  const from=packet.to-(packet.to-packet.from)*(length/packet.pcm.length)
  return {...packet,from,pcm:Buffer.from(packet.pcm.subarray(-length))}
}

function joinAudio(left,right){
  return {...right,from:left.from,pcm:Buffer.concat([left.pcm,right.pcm])}
}

function trimOverlap(text,previous){
  // Whisper can change punctuation and case at a batch boundary. Preserve
  // the original suffix and never split a Latin word or number in half.
  const tokens=value=>[...value.matchAll(/[\p{Script=Latin}\p{N}]+|[^\p{P}\s]/gu)]
  const before=tokens(previous),after=tokens(text)
  for(let size=Math.min(before.length,after.length,40);size>=1;size--){
    if(size===1&&after[0][0].length<2)break
    const offset=before.length-size,end=after[size-1].index+after[size-1][0].length
    let i=0
    while(i<size&&before[offset+i][0].toLowerCase()===after[i][0].toLowerCase())i++
    if(i===size)return text.slice(end).replace(/^[\p{P}\s]+/u,'')
  }
  return text
}

export class PlaybackAudio {
  constructor({transcriber=new LocalPlaybackTranscriber(),now=Date.now}={}){
    Object.assign(this,{transcriber,now,key:'__oriviiAudio_'+randomUUID(),state:'waiting',transcript:[]})
  }
  get status(){
    return {state:this.state,reason:this.reason||null,lastCaptureMs:this.lastCaptureMs,lastAsrMs:this.lastAsrMs,recognizedTo:this.recognizedTo,
      hasSpeech:this.transcript.some(cue=>cue.epoch===this.lastRequest?.epoch)}
  }
  update(state,reason){this.state=state;this.reason=messages[reason]}
  sample(options){
    if(this.state==='disabled'||options.signal?.aborted)return Promise.resolve()
    if(this.lastRequest?.epoch!==options.epoch||this.lastRequest?.source!==options.source||this.lastRequest?.url!==options.url){
      this.packet=null
      this.sealed=null
      this.overlap=null
      this.buffered=false
      this.recognizedTo=undefined
      if(this.lastRequest?.source!==options.source||this.lastRequest?.url!==options.url){
        this.transcript=[]
        this.retryAt=0
      }
    }
    this.lastRequest=options
    if(this.capturePending)return this.capturePending
    if(this.now()<(this.retryAt||0))return Promise.resolve()
    this.capturePending=this.capture(options).catch(()=>{
      if(this.current(options)){this.update('unavailable','browser-error');this.retryAt=this.now()+3000}
    }).finally(()=>{this.capturePending=null})
    return this.capturePending
  }
  current(request){
    const last=this.lastRequest
    return last&&this.state!=='disabled'&&!request.signal?.aborted&&last.epoch===request.epoch&&last.url===request.url&&last.source===request.source
  }
  async capture(options){
    const {browser,session,origin,url,source,epoch,drain}=options
    const started=this.now()
    const result=await browser.evaluate(playbackAudioScript({key:this.key,origin,url,source,epoch,drain}),{session,timeoutMs:1200})
    if(!this.current(options))return
    const packet=readPacket(result,options)
    this.lastCaptureMs=this.now()-started
    this.buffered=packet?.state==='listening'&&packet.buffered===true
    if(!packet||packet.state==='moved')return
    if(packet.state==='audio'){
      if(this.packet&&!contiguous(this.packet,packet))void this.process(true)
      const old=this.packet
      const next={...packet,options}
      // Keep one bounded pending window if decoding falls behind capture.
      this.packet=contiguous(old,next)?joinAudio(audioTail(old,TRANSCRIBE_MAX-next.pcm.length),next):next
      void this.process(options.paused||packet.ended||drain)
      return
    }
    if(['protected','unsupported','no-track'].includes(packet.state)){
      this.update('unavailable',packet.state)
      this.retryAt=this.now()+1000
      return
    }
    if(options.paused||packet.state==='silence'||packet.state==='ended')void this.process(true)
    if(packet.state==='silence')this.overlap=null
    if(!this.transcribing&&this.recognizedTo===undefined)this.update(packet.state==='waiting'?'waiting':'listening',packet.state)
    if(['waiting','listening','needs-play'].includes(packet.state)&&this.transcriber.prepare&&!this.warming&&!this.warmed)void this.warm(options)
  }
  async warm(options){
    const controller=new AbortController()
    this.warming=controller
    const signal=options.signal?AbortSignal.any([options.signal,controller.signal]):controller.signal
    try{
      await this.transcriber.prepare({signal})
      this.warmed=!signal.aborted
    }catch(error){
      if(this.current(options)&&!this.transcribing)this.transcriptionFailed(error)
    }finally{this.warming=null}
  }
  transcriptionFailed(error){
    this.update('unavailable',error?.message==='local-asr-missing'?'local-asr-missing':'local-asr-failed')
    this.retryAt=this.now()+15000
    this.warmed=false
    this.packet=null
    this.sealed=null
    this.overlap=null
  }
  async flush({epoch}){
    const request=this.lastRequest
    if(!request||request.epoch!==epoch)return
    await this.capturePending
    if(this.current(request)&&this.buffered)await this.sample({...request,drain:true})
    if(this.current(request))await this.process(true)
  }
  process(flush=false){
    const packet=this.packet
    if(!packet||!this.current(packet.options))return this.sealed||this.decoding
    if(this.sealed||this.transcribing&&!flush){
      if(flush)packet.flush=true
      return this.sealed||this.decoding
    }
    const previous=this.overlap
    const available=contiguous(previous,packet)?Math.min(previous.pcm.length,TRANSCRIBE_MAX-packet.pcm.length):0
    const minimum=available?Math.max(TRANSCRIBE_HOP,TRANSCRIBE_START-available):TRANSCRIBE_START
    if(!flush&&!packet.flush&&packet.pcm.length<minimum)return
    this.packet=null
    const input=available?joinAudio(audioTail(previous,available),packet):packet
    // A short leading overlap lets the next batch see words split at its boundary.
    this.overlap=audioTail(packet,TRANSCRIBE_OVERLAP)
    // Preserve the caller's exact audio boundary while the decoder is busy.
    // Further samples continue in a single bounded rolling window.
    if(this.transcribing){
      const tail=this.decoding.then(()=>{
        if(this.sealed!==tail)return
        this.sealed=null
        if(this.current(packet.options))return this.startDecode(input,packet,available)
      })
      this.sealed=tail
      return tail
    }
    return this.startDecode(input,packet,available)
  }
  startDecode(input,packet,available){
    this.decoding=this.decode(input,packet,available)
    return this.decoding
  }
  async decode(input,packet,available){
    const controller=new AbortController()
    this.transcribing=controller
    this.update('transcribing')
    const {options,pcm,from,to}=input
    const started=this.now()
    try{
      const signal=options.signal?AbortSignal.any([options.signal,controller.signal]):controller.signal
      const segments=await this.transcriber.transcribe(pcm,{signal})
      if(!this.current(options)||signal.aborted)return
      const factor=(to-from)/(pcm.length/PCM_BYTES_PER_SECOND)
      for(const segment of segments.slice(0,20)){
        if(typeof segment.text!=='string'||!segment.text.trim()||!Number.isFinite(segment.start)||!Number.isFinite(segment.end))continue
        let text=segment.text.trim().slice(0,600),start=Math.max(from,from+segment.start*factor)
        const end=Math.min(to,from+segment.end*factor)
        if(available&&start<packet.from){
          const covered=this.transcript.findLast(cue=>cue.epoch===options.epoch&&cue.from<end&&cue.to>start)
          if(covered){
            if(end<=packet.from)continue
            const trimmed=trimOverlap(text,covered.text)
            if(trimmed!==text){text=trimmed;start=Math.max(start,Math.min(packet.from,covered.to))}
          }
        }
        if(!text)continue
        if(end<=start||this.transcript.some(cue=>cue.epoch===options.epoch&&cue.text===text&&Math.abs(cue.from-start)<1))continue
        this.transcript.push({from:start,to:end,text,epoch:options.epoch,source:'playback-asr'})
      }
      this.transcript=this.transcript.filter(cue=>cue.to>=to-TRANSCRIPT_SECONDS).slice(-1600)
      this.recognizedTo=to
      this.lastAsrMs=this.now()-started
      this.update('ready')
    }catch(error){
      if(this.current(options))this.transcriptionFailed(error)
    }finally{
      this.transcribing=null
      if(!this.sealed&&this.packet)void this.process(this.lastRequest?.paused)
    }
  }
  cues({time,epoch,windowSeconds=35}){
    return this.transcript.filter(cue=>cue.epoch===epoch&&cue.to<=time+.04&&cue.to>=time-Math.min(windowSeconds,TRANSCRIPT_SECONDS))
      .map(({from,to,text,source})=>({from,to,text,source}))
  }
  async stop(){
    this.update('disabled')
    this.warming?.abort()
    this.transcribing?.abort()
    this.transcriber.stop?.()
    this.packet=null
    this.sealed=null
    this.overlap=null
    this.transcript=[]
    this.recognizedTo=undefined
    const request=this.lastRequest
    this.lastRequest=null
    if(!request)return
    await this.capturePending
    const {browser,session,origin,url,source,epoch}=request
    await browser.evaluate(playbackAudioScript({key:this.key,origin,url,source,epoch,stop:true}),{session,timeoutMs:700}).catch(()=>{})
  }
}
