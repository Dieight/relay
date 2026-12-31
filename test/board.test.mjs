import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../server/store.ts'
import { admin } from '../shared/model.ts'

const example = { goal: '验证构建', constraints: '在本地测试', acceptance: '可观察的验证结果' }

function fixture() {
  const db = new DatabaseSync(':memory:')
  const store = new Store((sql, ...args) => db.prepare(sql).all(...args))
  let time = 1000000
  const call = (actor, path, body, key = '', hash = 'hash' + time) => {
    const url = new URL(path, 'https://test.invalid')
    const command = {
      path: url.pathname,
      params: url.searchParams,
      body: body ?? {},
      method: body === undefined ? 'GET' : 'POST',
      key,
      fingerprint: JSON.stringify({ path, body }),
      issuedHash: hash,
    }
    return store.run(command, actor, time++)
  }
  const c = call(admin, '/agents', { id: 'codex', name: 'Codex' }, '', 'c1').agent
  const n = call(admin, '/agents', { id: 'agy', name: 'Antigravity' }, '', 'n1').agent
  const add = (data = {}) =>
    call(admin, '/tasks', { title: '部署测试', ...example, reviewMode: 'public', ...data }).task
  const step = (user, task, action, body = {}) =>
    call(user, '/tasks/' + task.id + '/' + action, { version: task.version, ...body }).task
  return { store, c, n, add, step, call }
}

test('claim lock, complete handoff, authorship and immutable previous handoffs', () => {
  const { store, c, n, add, step, call } = fixture()
  const start = add()
  const owned = step(c, start, 'claim')
  assert.throws(() => step(n, start, 'claim'), { code: 'stale' })
  assert.throws(() => step(n, owned, 'claim'), { code: 'taken' })
  assert.throws(() => step(n, owned, 'progress', { note: '抢写' }), { code: 'not_owner' })
  assert.throws(() => step(admin, owned, 'complete', { note: '代办' }), { code: 'not_owner' })
  const fifty = step(c, owned, 'progress', { progress: 50, note: '完成数据接入' })
  assert.throws(() => step(c, fifty, 'handoff', { next: '假交接' }), /已完成的工作/)
  assert.throws(() => step(c, fifty, 'handoff', { done: '不完整' }), /下一步/)
  const hand = step(c, fifty, 'handoff', {
    to: 'agy',
    done: '完成页面',
    next: '真机测试',
    context: '使用 dev 分支',
  })
  assert.equal(hand.progress, 50)
  assert.throws(() => step(c, hand, 'claim'), { code: 'reserved' })
  assert.equal(call(c, '/claim-next', {}).task, null)
  assert.equal(call(c, '/tasks?scope=available').tasks.length, 0)
  assert.equal(call(n, '/tasks?scope=available').tasks.length, 1)
  const first = call(n, '/claim-next', {}).task
  assert.deepEqual(hand.handoff, first.handoff)
  assert.equal(first.owner, n.id)
  assert.throws(() => step(c, first, 'progress', { note: '旧持有人' }), { code: 'not_owner' })
  assert.throws(() => step(c, fifty, 'complete', { note: '旧页面' }), { code: 'stale' })
  const back = step(n, first, 'handoff', { to: c.id, done: '验证真机', next: '复查' })
  const submitted = step(c, step(c, back, 'claim'), 'complete', { note: '已按要求完成' })
  assert.equal(submitted.stage, 'review')
  const final = step(n, submitted, 'approve', { note: '复查记录，验收通过' })
  assert.equal(final.progress, 100)
  const history = call(c, '/tasks/1').events
  assert.equal(history.length, 9)
  assert.equal(history.filter(e => e.handoff).at(-1).handoff.next, '真机测试')
  assert.equal(history[0].seq, store.revision())
  assert.equal(call(c, '/board?since=' + store.revision()).unchanged, true)
})

test('claim-next selects handoffs, priority, matching project and resumes active work', () => {
  const { c, n, add, step, call } = fixture()
  const a = add({ priority: 'low', project: 'X' })
  const b = add({ project: 'X', priority: 'high' })
  const other = add({ project: 'Y', to: 'agy' })
  const hand = step(n, step(n, a, 'claim'), 'handoff', { done: '分析', next: '验证' })
  assert.equal(call(n, '/claim-next', { project: 'Y' }).task.id, other.id)
  const first = call(c, '/claim-next', {})
  assert.equal(first.task.id, hand.id)
  assert.equal(call(c, '/claim-next', {}).resumed, true)
  assert.equal(call(c, '/claim-next', { another: true }).task.id, b.id)
  assert.equal(call(n, '/claim-next', { another: true }).task, null)
  assert.equal(call(c, '/tasks?scope=mine&project=X').tasks.length, 2)
})

test('ordinary Agent can author directed and public tasks without elevated permissions', () => {
  const { c, n, call, step } = fixture()
  const dot = call(admin, '/agents', { id: 'dot', name: 'Dot' }, '', 'd1').agent
  const directed = call(dot, '/tasks', {
    ...example,
    title: '定向任务',
    goal: '检查构建',
    project: '测试',
    priority: 'high',
    to: c.id,
  }).task
  assert.equal(dot.role, 'agent')
  assert.equal(directed.author, dot.id)
  assert.equal(directed.stage, 'ready')
  assert.equal(directed.owner, null)
  assert.equal(directed.target, c.id)
  assert.equal(directed.progress, 0)
  assert.equal(call(n, '/tasks/' + directed.id).task.id, directed.id)
  assert.throws(() => step(n, directed, 'claim'), { code: 'reserved' })
  assert.throws(() => step(dot, directed, 'claim'), { code: 'reserved' })
  assert.equal(call(c, '/tasks?scope=available').tasks[0].id, directed.id)
  const edited = step(dot, directed, 'edit', { acceptance: '核对测试结果' })
  const received = call(c, '/claim-next', {}).task
  assert.equal(received.id, edited.id)
  assert.equal(received.owner, c.id)
  assert.throws(() => step(dot, received, 'edit', { title: '不允许' }), { code: 'forbidden' })
  assert.throws(() => step(dot, received, 'progress', { progress: 20, note: '不允许' }), {
    code: 'not_owner',
  })
  const publicTask = call(dot, '/tasks', { title: '公共任务', ...example }).task
  assert.equal(publicTask.target, null)
  assert.equal(call(n, '/tasks?scope=available').tasks[0].id, publicTask.id)
  assert.equal(call(n, '/claim-next', {}).task.owner, n.id)
  assert.throws(() => call(dot, '/agents', { id: 'extra', name: 'Extra' }), { code: 'admin_only' })
})

test('request key is actor-scoped, single-use for a payload, safe after timeout', () => {
  const { call, c, n, add, store } = fixture()
  const create = () => call(c, '/tasks', { title: '不能重复创建', ...example }, 'request-001')
  const task = create().task
  const retry = create()
  assert.equal(retry.replayed, true)
  assert.deepEqual(retry.task, task)
  assert.throws(() => call(c, '/tasks', { title: '变更内容' }, 'request-001'), { code: 'key_reuse' })
  add()
  const next = who => call(who, '/claim-next', { another: true }, 'next-001')
  assert.equal(next(c).task.id, next(c).task.id)
  assert.notEqual(next(n).task.id, next(c).task.id)
  assert.equal(store.revision(), 6)
})

test('blocked, release, done, reopen, archive and restore obey roles', () => {
  const { c, n, add, step, call } = fixture()
  const task = add({ project: '网站', goal: '修复样式' })
  assert.throws(() => step(c, task, 'edit', { title: '隐形篡改' }), { code: 'forbidden' })
  const edited = step(admin, task, 'edit', { title: '新标题', to: c.id })
  assert.equal(edited.brief, task.brief)
  assert.throws(() => step(n, edited, 'claim'), { code: 'reserved' })
  const blocked = step(c, step(c, edited, 'claim'), 'block', { note: '缺少测试账号', progress: 25 })
  assert.throws(() => call(admin, '/agents/codex/disable', {}), { code: 'busy' })
  assert.throws(() => step(n, blocked, 'release', { note: '越权' }), { code: 'forbidden' })
  const active = step(c, blocked, 'resume')
  const ready = step(admin, active, 'release', { note: '切换机器' })
  assert.equal(ready.owner, null)
  const submitted = step(n, step(n, ready, 'claim'), 'complete', { note: '完成' })
  const done = step(admin, submitted, 'approve', { note: '验收通过' })
  assert.throws(() => step(n, done, 'archive'), { code: 'admin_only' })
  const archived = step(admin, done, 'archive')
  assert.equal(call(c, '/board').tasks.length, 0)
  assert.equal(call(c, '/tasks?archived=true').tasks[0].id, done.id)
  const reopened = step(admin, step(admin, archived, 'restore'), 'reopen', { note: '需再检查' })
  assert.equal(reopened.stage, 'ready')
  assert.equal(reopened.progress, 0)
})

test('new progress never loses an outstanding blocker and it follows handoff by default', () => {
  const { c, add, step } = fixture()
  const blocked = step(c, step(c, add(), 'claim'), 'block', { note: '需要测试账号' })
  const update = step(c, blocked, 'progress', { progress: 50, note: '先完成了本地校验' })
  assert.equal(update.blocker, '需要测试账号')
  const transfer = step(c, update, 'handoff', { done: update.note, next: '验证线上流程' })
  assert.equal(transfer.handoff.context, '需要测试账号')
  assert.equal(transfer.blocker, undefined)
})
test('private credentials, single use tickets, session revocation and role boundaries', () => {
  const { c, call, store } = fixture()
  const auth = (kind, token, now = 2) => store.authenticate(kind, token, 'owner-hash', now)
  const p = auth('bearer', 'c1')
  assert.equal(p.id, c.id)
  assert.equal(auth('exchange', 'owner-hash'), null)
  assert.equal(auth('session', 'c1'), null)
  assert.throws(() => call(c, '/agents', { id: 'other', name: 'Other' }), { code: 'admin_only' })
  assert.throws(() => call(c, '/agents/agy/rotate', {}), { code: 'admin_only' })
  store.grant(p, 'ticket', 'single-use', 1)
  assert.equal(auth('exchange', 'single-use').id, c.id)
  assert.equal(auth('exchange', 'single-use'), null)
  store.grant(p, 'ticket', 'expired', 1)
  assert.equal(auth('exchange', 'expired', 120001), null)
  store.grant(p, 'session', 'session-a', 1)
  assert.equal(auth('session', 'session-a').id, c.id)
  call(admin, '/agents/codex/rotate', {}, '', 'c2')
  assert.equal(auth('session', 'session-a'), null)
  assert.equal(auth('bearer', 'c1'), null)
  assert.equal(auth('bearer', 'c2').id, c.id)
  call(admin, '/agents/codex/disable', {})
  assert.equal(auth('bearer', 'c2'), null)
  assert.equal(call(admin, '/agents').actors.find(a => a.id === c.id).active, false)
  assert.doesNotMatch(JSON.stringify(call(admin, '/board')), /generation|credential|token|owner-hash/)
  for (let i = 0; i < 12; i++) store.fail('client', 1)
  assert.equal(store.blocked('client', 2), true)
  assert.equal(store.blocked('client', 60001), false)
})

test('input validation, version preconditions and pagination', () => {
  const { c, n, add, step, call } = fixture()
  assert.throws(() => add({ title: ' ' }), { code: 'invalid' })
  assert.throws(() => add({ to: 'missing' }), { code: 'invalid' })
  assert.throws(() => add({ goal: 'a'.repeat(3001) }), { code: 'invalid' })
  assert.throws(() => call(admin, '/agents', { id: 'admin', name: 'admin' }), { code: 'invalid' })
  const t = add()
  assert.throws(() => call(c, '/tasks/1/claim', {}), { code: 'version_required' })
  const a = step(n, t, 'claim')
  assert.throws(() => step(n, a, 'progress', { progress: 101, note: 'bad' }), { code: 'invalid' })
  for (let i = 0; i < 105; i++) add({ title: '测试 ' + i })
  const listing = call(c, '/tasks')
  assert.equal(listing.tasks.length, 100)
  assert.equal(call(c, '/tasks?after=' + listing.after).tasks.length, 6)
  const timeline = call(n, '/events')
  assert.equal(timeline.events.length, 50)
  assert.equal(call(n, '/events?before=' + timeline.before).events[0].seq, timeline.before - 1)
})

test('directed and open reviews, returns, changing recipients and immutable history', () => {
  const { c, n, add, step, call } = fixture()
  const start = add({ goal: '完成适配', constraints: '仅测试', acceptance: '两种宽度通过' })
  const working = step(c, step(c, start, 'claim'), 'progress', { progress: 65, note: '开发中' })
  assert.throws(() => step(c, working, 'submit', { to: 'codex', note: '自审' }), { code: 'self_review' })
  assert.throws(() => step(c, working, 'submit', { to: 'missing', note: '交付' }), { code: 'invalid' })
  assert.throws(() => step(c, working, 'submit', { to: 'agy', note: ' ' }), { code: 'invalid' })
  const first = step(c, working, 'submit', { to: 'agy', note: '交付 A / 浏览器验证步骤' })
  assert.equal(first.owner, c.id)
  assert.equal(first.review.round, 1)
  assert.equal(first.stage, 'review')
  assert.equal(first.progress, 65)
  assert.equal(call(c, '/claim-next', {}).task, null)
  assert.deepEqual(call(admin, '/tasks?scope=reviewable').tasks, [])
  assert.deepEqual(call(c, '/tasks?scope=reviewable').tasks, [])
  assert.deepEqual(
    call(n, '/tasks?scope=reviewable').tasks.map(t => t.id),
    [first.id],
  )
  assert.equal(call(n, '/tasks?scope=mine').tasks[0].id, first.id)
  assert.throws(() => step(admin, first, 'approve', { note: '非指定' }), { code: 'not_reviewer' })
  assert.throws(() => step(c, first, 'approve', { note: '提交者' }), { code: 'self_review' })
  assert.throws(() => step(c, first, 'complete', { note: '不应跳过' }), { code: 'wrong_stage' })
  assert.throws(() => step(admin, first, 'edit', { title: '换验收标准' }), { code: 'wrong_stage' })
  assert.throws(() => step(n, first, 'retargetreview', { to: 'admin' }), { code: 'forbidden' })
  assert.throws(() => step(admin, first, 'retargetreview', {}), { code: 'invalid' })
  assert.throws(() => step(admin, first, 'retargetreview', { to: 'codex' }), { code: 'self_review' })
  assert.throws(() => call(admin, '/agents/agy/disable', {}), { code: 'busy' })
  assert.throws(() => call(admin, '/agents/codex/disable', {}), { code: 'busy' })
  assert.throws(() => step(n, first, 'revise', { note: '' }), { code: 'invalid' })
  const changes = step(n, first, 'revise', { note: '缺 320px 验收图' })
  assert.equal(changes.stage, 'active')
  assert.equal(changes.progress, 65)
  assert.equal(changes.owner, c.id)
  assert.equal(changes.review.summary, first.review.summary)
  assert.equal(changes.review.feedback, '缺 320px 验收图')
  assert.equal(changes.review.decidedBy, n.id)
  assert.throws(() => step(admin, first, 'approve', { note: '晚到' }), { code: 'stale' })
  assert.equal(call(c, '/claim-next', {}).resumed, true)
  const second = step(c, changes, 'complete', { note: '交付 B / 新增 320px 截图', to: '' })
  assert.equal(second.review.round, 2)
  assert.deepEqual(
    call(n, '/tasks?scope=reviewable').tasks.map(t => t.id),
    [first.id],
  )
  assert.deepEqual(
    call(admin, '/tasks?scope=reviewable').tasks.map(t => t.id),
    [first.id],
  )
  const directed = step(c, second, 'retargetreview', { to: 'admin' })
  assert.throws(() => step(n, directed, 'approve', { note: '已不是公共审核' }), { code: 'not_reviewer' })
  const reopened = step(admin, directed, 'retargetreview', { to: '' })
  assert.equal(reopened.review.to, null)
  const result = step(admin, reopened, 'approve', { note: '实测两种尺寸均通过' })
  assert.equal(result.stage, 'done')
  assert.equal(result.progress, 100)
  assert.equal(result.owner, 'codex')
  assert.equal(result.review.decision, 'approved')
  assert.deepEqual(call(admin, '/tasks?scope=review').tasks, [])
  const h = call(c, '/tasks/' + first.id).events
  const firstSubmission = h.findLast(e => e.kind === 'submit')
  assert.equal(firstSubmission.reviewRound, 1)
  assert.equal(h[0].reviewRound, 2)
  assert.equal(firstSubmission.target, 'agy')
  assert.equal(firstSubmission.message, first.review.summary)
  assert.equal(h.filter(e => e.kind === 'submit').length, 2)
  assert.equal(h.find(e => e.kind === 'revise').message, '缺 320px 验收图')
})
test('legacy completed rows and historical complete events remain readable without a synthetic review', () => {
  const { store, c, call, add } = fixture()
  const old = {
    ...add({ goal: '兼容', constraints: '保留', acceptance: '能读取' }),
    owner: c.id,
    stage: 'done',
    progress: 100,
    note: '历史结果',
  }
  store.sql("UPDATE tasks SET stage='done',doc=? WHERE id=?", JSON.stringify(old), old.id)
  store.event({
    seq: 0,
    taskId: old.id,
    title: old.title,
    by: c.id,
    kind: 'complete',
    message: old.note,
    progress: 100,
    target: null,
    handoff: null,
    at: old.updatedAt,
  })
  const detail = call(c, '/tasks/' + old.id)
  assert.equal(detail.task.stage, 'done')
  assert.equal(detail.task.review, undefined)
  assert.equal(detail.events[0].kind, 'complete')
  assert.deepEqual(call(c, '/tasks?scope=reviewable').tasks, [])
})
