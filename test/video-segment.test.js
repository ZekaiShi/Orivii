import test from 'node:test'
import assert from 'node:assert/strict'
import {biliVideoTarget,mentionsVideoTarget,requestedVideoSegment,resolveBiliTarget,videoRange} from '../src/video-segment.js'

const bv='BV1bPno6bEvP'

test('explicit segment requests preserve the requested timestamps and Bilibili part',()=>{
  const request=`自己去看 https://www.bilibili.com/video/${bv}/?p=2 从 01:20 到 01:45 这段`
  assert.deepEqual(biliVideoTarget(request),{bv,p:2})
  assert.deepEqual(requestedVideoSegment(request),{from:80,to:105})
  assert.deepEqual(requestedVideoSegment('看第 5 秒到第 10 秒的画面'),{from:5,to:10})
  assert.deepEqual(requestedVideoSegment('看 1 分 20 秒到 1 分 45 秒这段'),{from:80,to:105})
  assert.deepEqual(requestedVideoSegment('自己听一下 00:13 到 00:24'),{from:13,to:24})
  assert.deepEqual(requestedVideoSegment('https://www.bilibili.com/video/'+bv+'/?p=2，听13到24秒'),{from:13,to:24})
  assert.deepEqual(requestedVideoSegment('Listen to 1:23.5 to 1:25'),{from:83.5,to:85})
  assert.deepEqual(biliVideoTarget(`看 https://www.bilibili.com/video/${bv}/ 第 2 P 的第 8 秒`),{bv,p:2})
  assert.deepEqual(requestedVideoSegment(`请看 https://www.bilibili.com/video/${bv}/?p=2&t=8.125`),{from:8.125,to:8.125})
})

test('ambiguous, hypothetical and negated clip references do not start extraction',()=>{
  for(const text of ['别去看 00:05 到 00:10','不要听 00:05 到 00:10','如果看 00:05 到 00:10 呢','解释这句话：\u201c看 00:05 到 00:10\u201d',
    '看 00:05 到 00:10 再看 00:20 到 00:25','你看现在是下午 01:20 了','刚才 10 秒前的画面']){
    assert.equal(requestedVideoSegment(text),null,text)
  }
  assert.equal(biliVideoTarget(`https://www.bilibili.com/video/${bv}/?p=2&p=3`),null)
  assert.throws(()=>videoRange(10,2),/有效的视频时间范围/)
  assert.throws(()=>videoRange(0,Infinity),/有效的视频时间范围/)
})

test('follow-up clips inherit only a unique recent video and can explicitly switch parts',()=>{
  const url='https://www.bilibili.com/video/'+bv+'/?p=2&t=35'
  const history=['是这段吗',url]
  assert.deepEqual(resolveBiliTarget('请听第 3 P 的 10 秒到 20 秒',history),{bv,p:3})
  assert.deepEqual(resolveBiliTarget('看第 5 秒',['换成 P4',url]),{bv,p:4})
  assert.deepEqual(resolveBiliTarget('看第 5 秒',history),{bv,p:2})
  assert.deepEqual(resolveBiliTarget('看 BV1fixture00 P3',history),{bv:'BV1fixture00',p:3})
  for(const text of ['BV123','https://b23.tv/short','https://example.org/video/'+bv,'BV1fixture00 '+bv,
    url+' '+url, url+'&p=4',url.replace('p=2','p=abc'),'第 0 P','第 -1 P','P1.5','第 1 P 和第 2 P']){
    assert.equal(resolveBiliTarget(text,history),null,text)
    assert.equal(resolveBiliTarget('看第 5 秒',[text,...history]),null,text)
  }
  assert.equal(mentionsVideoTarget('听一下 00:05 到 00:10'),false)
  assert.equal(mentionsVideoTarget('BV123'),true)
  assert.equal(mentionsVideoTarget('看第 0 P'),true)
  assert.equal(mentionsVideoTarget(url),true)
})
