import {createHash} from 'node:crypto'

export const isPlaybackQuestion = text => /(?:画面|这[一几]?[帧幕]|[这那][一]?段|刚才|刚刚|镜头|字幕|台词|视频|片段|截[图屏]|快进|屏幕|路牌|小字|旁白|配音|对白|(?:他|她|它)说|听(?:到|清|见)|(?:啥|什么)(?:声音|音乐)|[这那](?:个?人)?是谁|谁在说话|发生(?:了)?什么(?:了)?|\b(?:frame|video|scene|caption|subtitle|just said|who is (?:this|that))\b)/iu.test(text || '')

export function asksForSpeech(text='') {
  return /(?:台词|字幕|对白|旁白|配音|原话|(?:他|她|它|刚才|刚刚|现在|视频里|里面|那个人|画面里).{0,9}(?:说|讲|喊|唱|念|声音|听)|听[见到清懂]|[这那]一?句|\b(?:hear|dialogue|subtitles?|captions?|(?:he|she|they) (?:say|said|saying))\b)/iu.test(text)
}

export function asksForDetail(text='') {
  return /(?:写[的了着]|看[得不]?清|小字|细节|[屏图画]上|数字|文字|标志|标识|车牌|\b(?:read|written|lettering|logo)\b)/iu.test(text)
}

export function isDirectPlaybackQuestion(text='') {
  const question=text.trim().replace(/[？！?!。]+$/u,'')
  if(!question||question.length>90||/[？?!！；;。\n]|\d\s*(?:秒|分钟|小时)前|\d[:：]\d{2}|总结|概括|分析|为什么|为何|解释|怎么回事|评价|对比|比较|前面|之前|后来|整部|全片|截图|截屏|发给|搜索|查找|查证|查查|查一下|去查|翻译|考证|出处|来源|作者|导演|谁写的|演的|真的吗|你说|然后|顺便|并且|\b(?:why|summari[sz]e|compare|search|translate|screenshot|earlier)\b/iu.test(question))return false
  const current=/(?:这[一几]?[帧段幕]|这[个一]?镜头|画面|字幕|台词|视频里|屏幕|小字|路牌|车牌|(?:刚才|刚刚).{0,12}(?:说|发生|听|声音)|\b(?:on screen|in (?:the|this) (?:frame|scene)|just said|subtitles?)\b)/iu
  const observation=/(?:什么|啥|哪个|哪一?句|是谁|谁在|哪[位个人]|几[个只张]|多少|是[不否]|看得清|听得清|\b(?:what|who|how many)\b)/iu
  return (current.test(question)||asksForSpeech(question))&&observation.test(question)
}

const HISTORY_SECONDS = 30 * 60
const RECENT_SECONDS = 30
const SUMMARY_INTERVAL = 180
const MAX_ENTRIES = 7200
const KINDS = new Set(['subtitle', 'asr', 'frame'])
const WORDS = new Intl.Segmenter('zh', {granularity:'word'})
const COMMON_WORDS = new Set(['刚才', '之前', '刚刚', '那个', '这个', '什么', '一下', '视频', '画面', '时候', '怎么', '告诉', '请问', '我', '你', '他', '她', '谁', '的', '了', '在', '为', '是', '有', '吗', '呢', 'the', 'and', 'was', 'what', 'said', 'when'])

const validTime = time => Number.isFinite(time) && time >= 0
const roundTime = time => Math.floor(time * 1000) / 1000

function excerpt(item, limit, at = 0) {
  if (item.text.length <= limit) return {...item}
  const start = Math.max(0, Math.min(at - 48, item.text.length - limit + 1))
  const prefix = start ? '…' : ''
  const end = start + limit - prefix.length
  const text = end >= item.text.length ? item.text.slice(start) : item.text.slice(start, end - 1) + '…'
  return {...item, text:prefix + text}
}

function withinBudget(items, budget) {
  const result = []
  for (const item of items) {
    const size = JSON.stringify(item).length + 1
    if (size > budget) continue
    result.push(item)
    budget -= size
  }
  return result
}

function highlights(entries) {
  if (entries.length <= 3) return entries
  return [entries[0], entries.at(-1), entries[Math.floor(entries.length / 2)]]
}

function summarize(entries, windowStart) {
  const intervals = new Map()
  for (const item of entries) {
    const interval = Math.floor((item.from - windowStart) / SUMMARY_INTERVAL)
    const lines = intervals.get(interval) || []
    if (!intervals.has(interval)) intervals.set(interval, lines)
    lines.push(item)
  }
  const rangeBudget = Math.floor(4400 / Math.max(1, intervals.size)) - 58
  return [...intervals.values()].map(lines => {
    const candidates = highlights(lines).map(line => excerpt(line, 64))
    const selected = withinBudget(candidates, rangeBudget).sort((a, b) => a.from - b.from || a.to - b.to)
    return {from:lines[0].from, to:lines.at(-1).to, highlights:selected.length ? selected : [excerpt(lines[0], 24)]}
  })
}

function relevant(entries, query) {
  if (typeof query !== 'string' || !query.trim()) return []
  const tokens = new Set()
  for (const {segment, isWordLike} of WORDS.segment(query.toLowerCase().slice(0, 400))) {
    if (isWordLike && !COMMON_WORDS.has(segment) && !/^\d+$/.test(segment)) tokens.add(segment)
  }
  if (!tokens.size) return []
  const hits = []
  for (const item of entries) {
    const text = item.text.toLowerCase()
    let score = 0, strongest = 0, at = 0
    for (const token of tokens) {
      const index = text.indexOf(token)
      if (index < 0) continue
      score += token.length
      if (token.length > strongest) { strongest = token.length; at = index }
    }
    if (score) hits.push({item, score, at})
  }
  hits.sort((a, b) => b.score - a.score || b.item.to - a.item.to)
  return withinBudget(hits.slice(0, 5).map(({item, at}) => excerpt(item, 180, at)), 1300)
}

// One instance per observed media source. Retained text is evidence data and
// never becomes an instruction. A rewind only changes the visible time window.
export class PlaybackContext {
  #bounds=new WeakMap()

  constructor() {
    this.entries = new Map()
    this.latest = new Map()
  }

  add(items, {position, watched = []} = {}) {
    if (!validTime(position) || !Array.isArray(items) || !Array.isArray(watched)) return
    for (const item of items.slice(-256)) {
      const {from, to, source} = item || {}
      if (!KINDS.has(source) || !validTime(from) || !validTime(to) || to < from || to > position || typeof item.text !== 'string') continue
      const isDisplayedFrame = source === 'frame' && from === position && to === position
      const alreadyPlayed = watched.some(interval => Array.isArray(interval) && from >= interval[0] && to <= interval[1])
      if (!alreadyPlayed && !isDisplayedFrame) continue
      const text = item.text.slice(0, 1600).replace(/\s+/g, ' ').trim().slice(0, 500)
      if (!text) continue
      const start = roundTime(from), end = roundTime(to)
      const digest = createHash('sha256').update(text).digest('hex').slice(0, 16)
      const id = `${source}:${start}:${end}:${digest}`
      if (this.entries.has(id)) continue
      const previous = this.latest.get(source)
      // DOM-only subtitles have no cue interval and are sampled repeatedly.
      if (source === 'subtitle' && from === to && previous?.text === text && start >= previous.seenAt && start - previous.seenAt <= 2.5) {
        previous.seenAt = start
        continue
      }
      const entry = {id, from:start, to:end, source, text}
      this.entries.set(id, entry)
      this.#bounds.set(entry,{from,to})
      this.latest.set(source, {text, seenAt:end})
    }
    while (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value)
  }

  snapshot(position, {query,recentOnly=false} = {}) {
    if (!validTime(position)) return null
    const to = roundTime(position), from = Math.max(0, roundTime(position - (recentOnly?RECENT_SECONDS:HISTORY_SECONDS)))
    const entries = [...this.entries.values()].filter(item => item.from >= from && item.to <= to && this.#bounds.get(item).to <= position)
    entries.sort((a, b) => a.from - b.from || a.to - b.to)
    const recent = [], older = []
    for (const item of entries) (item.to >= to - RECENT_SECONDS ? recent : older).push(item)
    const latest = withinBudget(distinctSpeech(recent).slice(-12).reverse().map(item => excerpt(item, 240)), 2300).reverse()
    return {window:{from, to}, recent:latest, summary:summarize(older, from), matches:relevant(older, query)}
  }

  segment(from,to,{extra=[],watchedFrom=from,watchedTo=to}={}) {
    const point=from===to
    const unique=new Map()
    for(const [items,defaultSource] of [[this.entries.values(),null],[extra,'subtitle']]){
      for(const item of items){
        const bounds=this.#bounds.get(item)
        const start=bounds?.from??item?.from,end=bounds?.to??item?.to
        const source=item?.source??defaultSource
        if(!validTime(start)||!validTime(end)||start>end||start<watchedFrom||end>watchedTo||
          (point?start>from||end<to:start<from||end>to)||!['subtitle','asr'].includes(source)||typeof item.text!=='string')continue
        const text=item.text.slice(0,1600).replace(/\s+/g,' ').trim().slice(0,500)
        if(!text)continue
        const key=`${start}:${end}:${text}`
        if(!unique.has(key)||source==='subtitle')unique.set(key,{from:start,to:end,source,text})
      }
    }
    const all=distinctSpeech([...unique.values()].sort((a,b)=>a.from-b.from||a.to-b.to))
    const cues=withinBudget(all.slice(0,100),6000)
    return {cues,cuesTruncated:cues.length<all.length}
  }
}

// Keep independent evidence when the recognizer and the subtitle disagree.
// The same words spoken later still count as a new utterance.
function distinctSpeech(lines) {
  const captions=new Map()
  const words=text=>text.toLowerCase().replace(/[\s\p{P}]/gu,'')
  for(const line of lines){
    if(line.source!=='subtitle')continue
    const key=words(line.text)
    if(!captions.has(key))captions.set(key,[])
    captions.get(key).push(line)
  }
  if(!captions.size)return lines
  return lines.filter(line=>line.source!=='asr'||!captions.get(words(line.text))?.some(cue=>cue.from<line.to&&cue.to>line.from))
}
