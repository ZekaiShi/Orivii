import {DotError} from './vault.js'

const BV=/\bBV[0-9A-Za-z]{10}(?![0-9A-Za-z])/g
const BILI_LINK=/https?:\/\/(?:www\.|m\.)?bilibili\.com\/video\/BV[0-9A-Za-z]{10}(?=$|[/?#\s，。；！？，)\]])[^\s<>"'，。；！？)\]]*/gi
const PART=/(?:第\s*([+-]?\d+(?:\.\d+)?)\s*p\b|\bp\s*=?\s*([+-]?\d+(?:\.\d+)?)\b)/gi
const VIDEO_LINK=/https?:\/\/|\bwww\.|\b(?:b23\.tv|bilibili\.com)\/|\b(?:av|ep|ss)\d+\b/i
const BV_TOKEN=/\bBV[0-9a-z]*\b/gi
const partNumbers=text=>[...text.matchAll(PART)].map(m=>Number(m[1]??m[2]))
const STAMP='(?:\\d{1,4}:[0-5]\\d(?::[0-5]\\d)?(?:\\.\\d{1,3})?|\\d{1,4}\\s*分钟?(?:\\s*[0-5]?\\d(?:\\.\\d{1,3})?\\s*秒)?|\\d{1,5}(?:\\.\\d{1,3})?\\s*秒)'
const RANGE=new RegExp(`(?<![\\d:])(${STAMP})\\s*(?:到|至|[-–—~～]|\\bto\\b)\\s*(?:第\\s*)?(${STAMP})(?![\\d:])`,'giu')
const POINT=new RegExp(`(?<![\\d:])(${STAMP})(?![\\d:])`,'gu')

export function videoRange(from,to=from){
  if(!Number.isFinite(from)||!Number.isFinite(to)||from<0||to<from||to>86400)throw new DotError('请提供有效的视频时间范围，起点须早于或等于终点。','video_range')
  return {from,to}
}

export function biliVideoTarget(value){
  if(typeof value!=='string')return null
  const ids=new Set(value.match(BV)||[])
  if(ids.size!==1)return null
  const bv=[...ids][0],parts=new Set()
  let at
  for(const [link] of value.matchAll(BILI_LINK)){
    const url=new URL(link),pageNumbers=url.searchParams.getAll('p')
    if(pageNumbers.some(p=>!/^\d+$/.test(p)))return null
    for(const p of pageNumbers)parts.add(Number(p))
    const t=url.searchParams.get('t')
    if(t&&/^\d{1,5}(?:\.\d{1,3})?$/.test(t)&&Number(t)<=86400)at=Number(t)
  }
  for(const p of partNumbers(value.replace(BILI_LINK,' ')))parts.add(p)
  if(parts.size>1)return null
  const p=[...parts][0]??1
  return Number.isSafeInteger(p)&&p>=1&&p<=10000?{bv,p,...(at!==undefined?{at}:{})}:null
}

export function mentionsVideoTarget(text){
  return typeof text==='string'&&(VIDEO_LINK.test(text)||Boolean(text.match(BV_TOKEN))||partNumbers(text).length>0)
}

// An explicit new link (including one we cannot resolve) ends the search.
// A follow-up can change the part without repeating the BV.
export function resolveBiliTarget(text,history=[]){
  let part
  for(const value of [text,...history]){
    if(typeof value!=='string')continue
    const links=[...value.matchAll(BILI_LINK)]
    const plain=value.replace(BILI_LINK,' ')
    if(links.length>1||VIDEO_LINK.test(plain))return null
    const numbers=new Set(partNumbers(plain))
    const p=[...numbers][0]
    if(numbers.size>1||p!==undefined&&(!Number.isSafeInteger(p)||p<1||p>10000))return null
    const ids=plain.match(BV_TOKEN)||[]
    if(links.length||ids.length){
      const target=biliVideoTarget(value)
      if(!target||ids.some(id=>id!==target.bv))return null
      return {bv:target.bv,p:part??target.p}
    }
    part??=p
  }
  return null
}

function seconds(stamp){
  if(stamp.includes(':'))return stamp.split(':').reduce((sum,part)=>sum*60+Number(part),0)
  stamp=stamp.replace(/[\s钟]/gu,'')
  const [minutes,rest]=stamp.split('分')
  return rest!==undefined?Number(minutes)*60+Number(rest.replace(/秒$/u,'')):Number(stamp.slice(0,-1))
}

export function requestedVideoSegment(value){
  if(typeof value!=='string'||value.length>2000)return null
  const text=value.replace(/https?:\/\/[^\s<>"'，。；！？)\]]+/gi,' ').normalize('NFKC')
    .replace(/“[^”]*”|「[^」]*」|`[^`]*`/g,' ').trim()
    .replace(/(?<![\d:])(\d{1,5}(?:\.\d{1,3})?)\s*(到|至|[-–—~])\s*(?:第\s*)?(\d{1,5}(?:\.\d{1,3})?)\s*秒/gu,'$1秒$2$3秒')
  if(/^(?:请\s*)?(?:假设|假如|如果|翻译|改写|复述)|(?:别|不要|不用|不必|无需|先不)\s*(?:去|再)?(?:看|听|检查|观看)/.test(text))return null
  if(!/看|听(?!说)|播|片段|画面|帧|台词|字幕|对白|音频|声音|配音|说了|发生|\b(?:watch|listen|audio|sound|video|scene|segment|timestamp|frame|inspect)\b/i.test(text))return null
  const points=[...text.matchAll(POINT)],ranges=[...text.matchAll(RANGE)]
  if(ranges.length===1&&points.length===2)return {from:seconds(ranges[0][1]),to:seconds(ranges[0][2])}
  if(points.length===1&&!/前|后|最近|过去|接下来|以内|上午|下午|凌晨|几点|early|after|before|last\s*\d|\b(?:am|pm)\b/i.test(text)){
    const from=seconds(points[0][1]);return {from,to:from}
  }
  const at=biliVideoTarget(value)?.at
  return !points.length&&at!==undefined?{from:at,to:at}:null
}
