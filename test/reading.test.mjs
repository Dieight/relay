import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chapters,
  excerpt,
  firstChapter,
  planParts,
  readingHash,
  readingSize,
  readRoute,
  sizes,
} from '../src/reading.ts'

test('reading routes are distinct for demo and signed-in users, with no ambiguous task ids', () => {
  for (const demo of [false, true]) {
    for (const chapter of [undefined, ...Object.keys(chapters)]) {
      const link = readingHash(demo, 16, chapter)
      assert.deepEqual(readRoute(link, demo), { id: 16, chapter })
      assert.equal(readRoute(link, !demo), null)
    }
    assert.deepEqual(readRoute(readingHash(demo), demo), { id: undefined, chapter: undefined })
    assert.deepEqual(readRoute(readingHash(demo, undefined, 'guide'), demo), {
      id: undefined,
      chapter: 'guide',
    })
  }
  for (const bad of [
    '#task-16',
    '#ticket=demo',
    '#read-0',
    '#read-016',
    '#read-1234567890123456',
    '#read/review',
    '#read-16/missing',
    '#read-16/constructor',
    '#read-1/__proto__',
    '#read-1/plan?a=1',
    '#read-2/plan/more',
  ])
    assert.equal(readRoute(bad, false), null)
})

test('first readable chapter reflects actual state and leaves an explicit route independent', () => {
  const review = { decision: 'approved', feedback: 'verified' }
  assert.equal(firstChapter({ stage: 'done', review }), 'review')
  assert.equal(firstChapter({ stage: 'review', review: { summary: 'ready' } }), 'report')
  assert.equal(
    firstChapter({ stage: 'active', note: 'fix', review: { decision: 'changes', feedback: 'fix' } }),
    'review',
  )
  assert.equal(
    firstChapter({ stage: 'active', note: 'retested', review: { decision: 'changes', feedback: 'fix' } }),
    'history',
  )
  for (const stage of ['handoff', 'blocked']) assert.equal(firstChapter({ stage }), 'history')
  assert.equal(firstChapter({ stage: 'queued' }), 'plan')
  assert.equal(firstChapter({ stage: 'done' }), 'plan')
})

test('plan shows acceptance criteria as expected results and preserves original prompts and legacy prose', () => {
  const brief = '目标：测试\n边界条件：只读\n验收结果：符合要求'
  const fullPrompt = '**原文** <sample>行首\n   结尾'
  const parts = planParts({ brief, fullPrompt })
  assert.deepEqual(
    parts.map(p => p.text),
    ['测试', '只读', '符合要求', fullPrompt, brief],
  )
  assert.equal(parts[2].title, '预期验收结果')
  assert.ok(parts[3].raw && parts[4].raw)
  assert.deepEqual(planParts({ brief: '旧原文\n验收结果：建议' }), [
    { title: '任务描述', text: '旧原文\n验收结果：建议' },
  ])
  assert.deepEqual(
    planParts({ goal: '新', constraints: '只读', acceptance: '通过', legacyBrief: brief }).map(p => p.text),
    ['新', '只读', '通过', brief],
  )
})

test('size preferences have big defaults, reject malformed values and round-trip each supported size', () => {
  for (const invalid of [null, '', '22', '-40', 'NaN', '104', '40px']) {
    assert.equal(readingSize(invalid, false), 40)
    assert.equal(readingSize(invalid, true), 32)
  }
  for (const px of sizes) assert.equal(readingSize(String(px), false), px)
  assert.equal(sizes.at(-1), 64)
})

test('summary excerpts preserve exact source content up to cutoff and keep surrogate pairs together', () => {
  assert.equal(excerpt('  完成😈测试  ', 3), '完成😈…')
  assert.equal(excerpt('  原文  ', 2), '原文')
  assert.equal(excerpt('首行'.repeat(12) + '\r\n## 第二段'), '首行'.repeat(12) + '…')
})
