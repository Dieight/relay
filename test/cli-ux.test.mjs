import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { run } from '../public/relay.mjs'
import { fixture } from './wake-fixture.mjs'
const old = 'c'.repeat(40),
  next = 'a'.repeat(40),
  nextSha = '2'.repeat(64)
const setup = async t => {
  const f = await fixture()
  t.after(() => f.mf.dispose())
  return f
}
const route = t => '/tasks/' + t.id
const call = (f, actor, t, action, body = {}) =>
  f.call(actor, route(t) + '/' + action, { version: t.version, ...body }).then(v => v.task)
const cli = async (f, actor, args, body, raw = false) => {
  let out
  await run(
    [...args.map(String), ...(body ? ['--stdin'] : []), ...(raw ? [] : ['--json'])],
    () => actor,
    actor + '-task',
    {
      actor,
      send: f.call,
      write: s => (out = raw ? s : JSON.parse(s)),
      input: Readable.from([JSON.stringify(body ?? {})]),
    },
  )
  return out
}
const proof = (commit = next, artifactHash = nextSha) => ({
  commit,
  artifactHash,
  scope: 'local fixture',
  checks: [{ name: 'binary', status: 'passed', result: 'verified exact binary' }],
})
const experience = { structured: true, experience: { method: 'hands_on', to: 'admin' } }

test('unknown JSON fields, malformed input and conflicting text modes identify the command and prevent sends', async () => {
  const ask = (args, input) =>
    run(args, () => assert.fail('must reject before reading token'), 'agy-task', {
      input: Readable.from([input]),
      write: () => {},
    })
  await assert.rejects(
    ask(['comment', '26', '--stdin'], '{"visibility":true,"typo":42}'),
    e =>
      e.message.includes('visibility') &&
      e.message.includes('typo') &&
      e.message.includes(
        'comment 允许字段：text, replyTo, candidate, candidateCommit, candidateHash, markRead',
      ),
  )
  await assert.rejects(
    ask(['comment', '26', '--stdin'], '{"text":"open"'),
    /无效的 UTF-8 JSON.*comment 允许字段/,
  )
  await assert.rejects(ask(['comment', '26', '--stdin'], '[]'), /必须是 JSON 对象；comment 允许字段/)
  await assert.rejects(ask(['comment', '26', '--text-stdin', '--text', 'a'], 'b'), /重复指定正文/)
  await assert.rejects(ask(['comment', '26', '--text-file', 'abc', '--stdin'], '{}'), /不可同时使用/)
  await assert.rejects(ask(['claim', '26', '--text-stdin'], 'a'), /单一正文/)
  await assert.rejects(ask(['comment', '26', '--text-stdin'], Buffer.from([255])), /有效 UTF-8/)
})

test('help is concise and operation groups are reachable without an account', async () => {
  const get = async topic => {
    let text
    await run(['help', ...(topic ? [topic] : [])], () => assert.fail('help read token'), 'agy-task', {
      write: s => (text = s),
    })
    return text
  }
  assert.ok((await get()).split('\n').length <= 12)
  for (const [topic, required] of [
    ['review', 'verification'],
    ['wake', 'wake-status'],
    ['admin', 'migration'],
    ['input', '--text-stdin'],
    ['inbox', '--group-by'],
    ['all', '--candidate-hash'],
  ])
    assert.ok((await get(topic)).includes(required), topic)
  await assert.rejects(get('xyz'), /未知帮助分组/)
})

test('scoped stale hint counts only visible comments, candidate refresh and formal submission clear it', async t => {
  const f = await setup(t)
  let a = await f.active('agy', { workflow: experience })
  const id = a.id,
    show = async actor => (await cli(f, actor, ['show', id])).task
  const origin = await cli(f, 'agy', ['comment', id], { text: '登记非正式线索', candidate: { commit: old } })
  assert.equal((await show('agy')).reportedCandidate.stale, false)
  const newer = await cli(f, 'agy', ['comment', id], { text: '已经改好了，请看工作区；不写新的候选标识。' })
  const later = await cli(f, 'dot', ['comment', id], { text: '补充复验意见', replyTo: newer.message.id })
  const hint = (await show('dot')).reportedCandidate
  assert.deepEqual(
    [hint.formal, hint.commit, hint.messageId, hint.stale, hint.newerMessages, hint.latestMessageId],
    [false, old, origin.message.id, true, 2, later.message.id],
  )
  assert.match(await cli(f, 'dot', ['show', id], undefined, true), /已落后.*2 条留言.*--candidate-commit/)
  a = await call(f, 'admin', a, 'visibility', { visibility: 'public' })
  assert.equal((await show('outside')).reportedCandidate, null)
  const fresh = await cli(f, 'agy', [
    'comment',
    id,
    '--text',
    '本轮待审',
    '--candidate-commit',
    next,
    '--candidate-hash',
    nextSha,
  ])
  assert.equal((await show('dot')).reportedCandidate.stale, false)
  assert.equal((await show('dot')).reportedCandidate.messageId, fresh.message.id)
  a = await call(f, 'admin', a, 'visibility', { visibility: 'private' })
  await cli(f, 'dot', ['comment', id], { text: '这条评论仅历史私密范围可读' })
  a = await call(f, 'admin', a, 'visibility', { visibility: 'public' })
  assert.equal((await show('outside')).reportedCandidate.newerMessages, 0)
  assert.equal((await show('dot')).reportedCandidate.newerMessages, 1)
  a = await call(f, 'agy', a, 'submit', { note: '正式交付', evidence: proof(), experienceEntry: '实机测试' })
  const formal = await show('dot')
  assert.equal(formal.formalReview.commit, next)
  assert.equal(formal.reportedCandidate, null)
  assert.match(formal.nextAction, /等待\s*@dot-review.*本轮正式交付/)
  a = await call(f, 'dot-review', a, 'approve', { note: '独立复验通过', verification: proof(), findings: [] })
  assert.match((await show('admin')).nextAction, /技术已通过.*relay-home.*体验/)
})

test('grouped mixed unread is short, cursor-exact, read-only; precise full scope is opt-in', async t => {
  const f = await setup(t),
    a = await f.active('agy'),
    b = await f.active('agy')
  const big = '@dot ' + '长文中含有多行🙂。\n'.repeat(130)
  const ids = []
  for (let i = 0; i < 15; i++)
    ids.push((await cli(f, 'agy', ['comment', (i % 2 ? a : b).id], { text: big + i })).message.id)
  const get = async (args = [], raw = false) => cli(f, 'dot', ['inbox', 'unread', ...args], undefined, raw)
  const first = await get()
  assert.equal(first.items.length, 12)
  assert.equal(first.unread, 15)
  assert.equal(first.groups.length, 2)
  assert.equal(
    first.groups.reduce((n, g) => n + g.pageCount, 0),
    12,
  )
  assert.equal(first.before, ids[3])
  assert.ok(!JSON.stringify(first).includes('长文'))
  const second = await get(['--before', first.before])
  assert.deepEqual(
    [...first.items, ...second.items].map(i => i.message.id),
    ids.toReversed(),
  )
  assert.equal(second.before, null)
  const small = await get(['--limit', 2, '--group-by', 'task'])
  assert.equal(small.items.length, 2)
  assert.equal(small.groupScope, 'tasks')
  assert.deepEqual(small.groups.map(g => g.count).toSorted(), [7, 8])
  const g1 = await get(['--limit', 1, '--group-by', 'task'])
  const g2 = await get(['--limit', 1, '--group-by', 'task', '--before', g1.before])
  assert.notEqual(g1.groups[0].taskId, g2.groups[0].taskId)
  assert.equal(g2.before, null)
  assert.match(await get(['--group-by', 'task'], true), /共 8 条/)
  const scoped = await get(['--task', a.id, '--limit', 1])
  assert.equal(scoped.groups, undefined)
  assert.equal(scoped.items.length, 1)
  assert.ok(Array.from(scoped.items[0].message.preview).length <= 72)
  const all = await get(['--task', a.id, '--full'])
  assert.equal(all.items.length, 7)
  assert.equal(all.items[0].message.text, big + 13)
  assert.ok((await get(['--limit', 1], true)).includes('本页 1 条'))
  assert.ok((await get(['--group-by', 'none'], true)).includes('工单 #'))
  assert.equal((await get()).unread, 15)
  const bytes = x => Buffer.byteLength(JSON.stringify(x), 'utf8')
  const sizes = { full: bytes(await get(['--full'])), default: bytes(first), grouped: bytes(small) }
  assert.ok(sizes.default < sizes.full / 8)
  assert.ok(sizes.grouped < sizes.default)
  t.diagnostic('15 synthetic long notices (UTF-8 bytes): ' + JSON.stringify(sizes))
  assert.deepEqual((await cli(f, 'outside', ['inbox', 'unread', '--group-by', 'task'])).groups, [])
  await assert.rejects(
    cli(f, 'outside', ['inbox', 'unread', '--task', a.id, '--group-by', 'task']),
    e => e.status === 404,
  )
  await assert.rejects(get(['--limit', 51]), /最多 50/)
  await assert.rejects(get(['--group-by', 'banana']), /只支持/)
})

test('old server ignoring preview and limit cannot flood compact CLI or lose pagination', async () => {
  const items = [5, 4, 3, 2, 1].map(id => ({
    taskId: 26,
    title: 'T',
    reason: 'reply',
    readAt: null,
    message: { id, text: 'X'.repeat(3900) },
  }))
  let text
  const base = ['inbox', 'unread', '--limit', '2', '--task', '26']
  const get = async args => {
    await run([...base, ...args, '--json'], () => '', 'agy-task', {
      send: async () => ({ items, unread: 5, before: null }),
      write: s => (text = s),
    })
    return JSON.parse(text)
  }
  const result = await get([])
  assert.deepEqual(
    result.items.map(i => i.message.id),
    [5, 4],
  )
  assert.equal(result.before, 4)
  assert.ok(text.length < 800)
  const full = await get(['--full'])
  assert.equal(full.items.length, 2)
  assert.equal(full.items[0].message.text.length, 3900)
})

test('next action follows legacy candidate guard, and external wording is independent of hidden history', async t => {
  const f = await setup(t),
    show = async (actor, a) => (await cli(f, actor, ['show', a.id])).task.nextAction
  const getBoard = async (actor, a) => (await f.call(actor, '/board')).nextActions[a.id]
  const getDetail = async (actor, a) => (await f.call(actor, route(a))).nextAction
  let a = await f.active('agy')
  a = await call(f, 'agy', a, 'submit', { note: '提交 commit ' + old })
  const ordinary = await show('dot-review', a)
  assert.match(ordinary, /@dot-review.*复核/)
  assert.equal(await getBoard('dot-review', a), undefined)
  const before = a.version
  const ordinaryComment = await cli(f, 'agy', ['comment', a.id], {
    text: '登记当前正式对应线索',
    candidate: { commit: old },
  })
  assert.equal(await show('dot-review', a), ordinary)
  const changed = await cli(f, 'agy', ['comment', a.id], {
    text: '新版候选待审',
    candidate: { commit: next },
  })
  assert.equal((await f.call('admin', route(a))).task.version, before)
  const conflict = await show('dot-review', a)
  assert.match(conflict, /当前不能作出审核决定.*管理员.*原执行者正式重新送审/)
  for (const who of ['admin', 'agy', 'dot-review']) {
    assert.equal(await show(who, a), conflict)
    assert.equal(await getBoard(who, a), conflict)
    assert.equal(await getDetail(who, a), conflict)
  }
  for (const action of ['approve', 'revise'])
    await assert.rejects(
      call(f, 'dot-review', a, action, { note: '复核' }),
      e => e.code === 'candidate_conflict',
    )
  a = await call(f, 'admin', a, 'visibility', { visibility: 'public' })
  a = await call(f, 'admin', a, 'retargetreview', { to: 'outside' })
  const hidden = await show('outside', a)
  assert.equal(await getBoard('outside', a), hidden)
  assert.equal(await getDetail('outside', a), hidden)
  assert.equal((await cli(f, 'outside', ['show', a.id])).task.reportedCandidate, null)
  assert.ok(
    !hidden.includes('候选') &&
      !hidden.includes(old) &&
      !hidden.includes(next) &&
      !hidden.includes(String(changed.message.id)),
  )
  // Generic advice remains neutral even when an unrelated valid public old
  // task has no hidden candidate; the absence/presence of private material does not enter this branch.
  let b = await f.active('agy', { visibility: 'public' })
  b = await call(f, 'agy', b, 'submit', { note: '旧单公开交付 commit ' + old })
  const neutral = await show('outside', b)
  assert.equal(neutral, hidden)
  assert.equal(neutral, await getBoard('outside', b))
  b = await call(f, 'admin', b, 'visibility', { visibility: 'private' })
  await cli(f, 'agy', ['comment', b.id], { text: '私有补充', candidate: { commit: next } })
  b = await call(f, 'admin', b, 'visibility', { visibility: 'public' })
  assert.equal(await show('outside', b), neutral)
  assert.equal(await getBoard('outside', b), neutral)
  assert.equal(await getDetail('outside', b), neutral)
  assert.equal((await cli(f, 'outside', ['show', b.id])).task.reportedCandidate, null)
  assert.match(await show('dot-review', b), /当前不能作出审核决定/)

  // Full and compact keep historical visibility rules, private-only lookup remains absent.
  await assert.rejects(cli(f, 'outside', ['message', ordinaryComment.message.id]), e => e.status === 404)
  // Owner cannot resolve the conflict with normal review; administrator migration followed by fresh submit instead.
  a = await call(f, 'admin', a, 'retargetreview', { to: 'dot-review' })
  const preview = await f.call('admin', route(a) + '/migration')
  a = await call(f, 'admin', a, 'migrate', {
    expectedRound: preview.expectedRound,
    expectedMessageId: preview.expectedMessageId,
    confirm: true,
    workflow: { structured: true },
  })
  assert.match(await show('admin', a), /旧单已迁移.*@agy.*正式重新提交/)
  assert.equal(await getBoard('admin', a), undefined)
  a = await call(f, 'agy', a, 'submit', { note: '正式新交付', evidence: proof() })
  assert.match(await show('dot-review', a), /@dot-review.*复核/)
  assert.equal(await getBoard('dot-review', a), undefined)
  let c = await f.active('agy')
  c = await call(f, 'agy', c, 'submit', { note: '旧交付未填标识' })
  await cli(f, 'agy', ['comment', c.id], { text: '记录候选', candidate: { artifactHash: nextSha } })
  assert.match(await show('admin', c), /无法确认一致.*管理员/)
})
