import test from 'node:test'
import assert from 'node:assert/strict'
import {asksForDetail,asksForSpeech,isDirectPlaybackQuestion,PlaybackContext} from '../src/playback-context.js'

const line = (from, to, text, source = 'subtitle') => ({from, to, text, source})

test('playback text only uses the observed source and leaves skipped or future material out after a seek', () => {
  const context = new PlaybackContext()
  context.add([
    line(3, 8, '已播放的台词'),
    line(15, 24, '正好跨过未播放的部分'),
    line(35, 37, '已播放的音轨', 'asr'),
    line(41, 43, '正在加载的未来内容'),
    line(32, 33, '来源不明', 'other'),
    line(40, 40, '当前暂停画面', 'frame'),
  ], {position:40, watched:[[0, 18], [30, 39]]})
  const all = JSON.stringify(context.snapshot(40))
  assert.match(all, /已播放的台词/)
  assert.match(all, /已播放的音轨/)
  assert.match(all, /当前暂停画面/)
  assert.doesNotMatch(all, /正好跨过|未来内容|来源不明/)
  const reopened = JSON.stringify(context.snapshot(15))
  assert.match(reopened, /已播放的台词/)
  assert.doesNotMatch(reopened, /已播放的音轨|当前暂停画面/)
})

test('recent transcript deduplicates active cues without merging distant repetitions', () => {
  const context = new PlaybackContext()
  const item = line(10, 12, '收到')
  context.add([item, item, line(12.5, 12.5, '收到'), line(20, 20, '收到')], {position:23, watched:[[0, 23]]})
  const {recent} = context.snapshot(23)
  assert.deepEqual(recent.map(item => item.from), [10, 20])
  assert.equal(new Set(recent.map(item => item.id)).size, 2)
})

test('last 30 minutes are summarized in timestamped excerpts with bounded recent and relevant material', () => {
  const context = new PlaybackContext()
  for (let i = 0; i < 365; i++) {
    const from = i * 5
    const text = i === 120 ? `${'已经播过一段对话。'.repeat(30)}约定在朱雀门碰面` : `片段${i} ${'回顾画面和台词'.repeat(80)}`
    context.add([line(from, from + 3, text, i % 2 ? 'subtitle' : 'asr')], {position:from + 3, watched:[[0, from + 3]]})
  }
  const snapshot = context.snapshot(1825, {query:'刚才谁在朱雀门碰面？'})
  assert.deepEqual(snapshot.window, {from:25, to:1825})
  assert.equal(snapshot.summary.length, 10)
  assert.equal(snapshot.summary[0].highlights[0].from, 25)
  assert.equal(snapshot.matches[0].from, 600)
  assert.equal(snapshot.matches[0].source, 'asr')
  assert.match(snapshot.matches[0].text, /朱雀门碰面/)
  assert.ok(snapshot.recent.every(item => item.to >= 1795 && item.to <= 1825))
  assert.ok(JSON.stringify(snapshot).length < 8300)
  const current = context.snapshot(1825, {query:'朱雀门',recentOnly:true})
  assert.deepEqual(current.window, {from:1795, to:1825})
  assert.deepEqual(current.summary, [])
  assert.deepEqual(current.matches, [])
  assert.deepEqual(current.recent, snapshot.recent)
})

test('the transcript uses one copy of overlapping captions and speech, keeping later repetitions and discrepancies',()=>{
  const context=new PlaybackContext()
  context.add([line(1,3,'马上到。'),line(1.5,3.1,'马上到','asr'),line(1.5,3,'山上到','asr'),line(5,6,'马上到','asr')],
    {position:6,watched:[[0,6]]})
  for(const items of [context.snapshot(6).recent,context.segment(0,6).cues]){
    assert.deepEqual(items.map(c=>c.text),['马上到。','山上到','马上到'])
  }
  context.add([line(6,6.0008,'未播完的字幕')],{position:7,watched:[[0,7]]})
  assert.doesNotMatch(JSON.stringify(context.snapshot(6.0001)),/未播完/)
})

test('speech questions ask to finish the audio batch and fine lettering gets a detailed frame',()=>{
  assert.ok(asksForSpeech('刚才她说了啥？'))
  assert.ok(asksForSpeech('这句台词是什么？'))
  assert.ok(asksForDetail('现在画面里的路标上写着什么？'))
  assert.equal(asksForSpeech('画面里的猫在干什么？'),false)
  assert.equal(asksForDetail('这段发生了什么？'),false)
})

test('only questions about the immediate media evidence use the short reply path', () => {
  for (const text of ['现在画面里最清楚的物体是什么？', '屏幕上的小字写的是什么？', '刚才他说了什么？', '她在说什么？', '旁白讲了啥？', 'What is on screen?']) {
    assert.equal(isDirectPlaybackQuestion(text), true, text)
  }
  for (const text of ['现在情况是什么？', '刚才你说了什么？', '之前画面里的人是谁？', '05:20 画面里是什么？',
    '这段台词是什么意思，帮我查一下。', '总结这段视频讲了什么。', '截图给我，这是什么？']) {
    assert.equal(isDirectPlaybackQuestion(text), false, text)
  }
})
