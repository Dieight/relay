import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { build } from 'esbuild'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'

const origin = 'https://relay.example.invalid'
const owner = 'rl_' + randomBytes(32).toString('hex')
let mf, dot, reviewer, otherReviewer, friend, outsider, foreignReviewer
before(async () => {
  const bundled = await build({
    entryPoints: ['server/index.ts'],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
    external: ['cloudflare:workers'],
  })
  mf = new Miniflare(
    convertV4MiniflareOptions({
      name: 'discussion-review-integration',
      modules: true,
      script: bundled.outputFiles[0].text,
      compatibilityDate: '2026-12-01',
      bindings: { OWNER_HASH: createHash('sha256').update(owner).digest('hex') },
      durableObjects: { BOARD: { className: 'RelayBoard', useSQLite: true } },
    }),
  )
  await mf.ready
  dot = good(await request(owner, '/agents', { id: 'dot', name: 'Dot' }))
  reviewer = good(
    await request(owner, '/agents', { id: 'dot-review', name: 'Independent reviewer', role: 'reviewer' }),
  )
  otherReviewer = good(
    await request(owner, '/agents', { id: 'review-backup', name: 'Backup reviewer', role: 'reviewer' }),
  )
  friend = good(await request(owner, '/accounts', { id: 'friend', name: 'Foreign user' }))
  outsider = good(await request(friend.token, '/agents', { id: 'friend-agent', name: 'Foreign Agent' }))
  foreignReviewer = good(
    await request(friend.token, '/agents', { id: 'friend-review', name: 'Foreign review', role: 'reviewer' }),
  )
})
after(async () => {
  await mf?.dispose()
})
async function request(token, path, body, key) {
  const res = await mf.dispatchFetch(origin + '/api/v1' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = await res.json()
  return { status: res.status, data: json }
}
function good(result) {
  assert.equal(result.status, 200, JSON.stringify(result.data.error))
  return result.data
}
function denied(result, status, code) {
  assert.equal(result.status, status)
  if (code) assert.equal(result.data.error?.code, code)
}
const fields = { goal: '跨功能复验', constraints: '使用隔离测试', acceptance: '权限限制准确' }
const route = t => '/tasks/' + t.id
async function make(title, extra = {}) {
  return good(await request(dot.token, '/tasks', { title, ...fields, to: 'dot', ...extra })).task
}
async function act(actor, t, kind, body = {}, key) {
  return good(await request(actor, route(t) + '/' + kind, { version: t.version, ...body }, key)).task
}
async function say(actor, t, text, replyTo, key) {
  return good(
    await request(
      actor,
      route(t) + '/messages',
      { text, ...(replyTo === undefined ? {} : { replyTo }) },
      key,
    ),
  )
}
async function thread(actor, t) {
  return good(await request(actor, route(t) + '/messages')).messages
}
async function inbox(actor) {
  return good(await request(actor, '/inbox'))
}
async function denyTask(actor, t) {
  for (const suffix of ['', '/messages']) denied(await request(actor, route(t) + suffix), 404, 'not_found')
}
function has(items, id) {
  return items.some(x => x.message.id === id)
}

test('review-only discussion is granted per actual assignment, not planned identity, and removed on retarget or decision', async () => {
  const created = await make('独立审核讨论', { reviewMode: 'independent', reviewer: 'dot-review' })
  const ordinary = await make('其他公共工单', { visibility: 'public', reviewMode: 'public', reviewer: '' })
  const old = await say(dot.token, created, '同账户的预备验收说明')
  await denyTask(reviewer.token, created)
  await denyTask(reviewer.token, ordinary)
  const unrelatedRevision = good(await request(reviewer.token, '/board')).revision
  await say(dot.token, ordinary, '无关公开任务留言')
  assert.equal(good(await request(reviewer.token, '/board')).revision, unrelatedRevision)
  assert.equal((await inbox(reviewer.token)).items.length, 0)
  denied(await request(reviewer.token, route(created) + '/follow', { enabled: true }), 404, 'not_found')
  denied(
    await request(dot.token, route(created) + '/messages', { text: '@dot-review 未实际授权' }),
    403,
    'mention_forbidden',
  )
  const work = await act(dot.token, created, 'claim')
  const pending = await act(dot.token, work, 'submit', { note: '实际测试附件待核对' })
  assert.equal(pending.review.to, 'dot-review')
  assert.equal((await thread(reviewer.token, pending))[0].id, old.message.id)
  const ask = await say(dot.token, pending, '@dot-review 请核对验收证据')
  assert.ok(has((await inbox(reviewer.token)).items, ask.message.id))
  assert.equal((await inbox(reviewer.token)).unread, 2)
  const system = (await inbox(reviewer.token)).items.find(i => i.reason === 'technical_review')
  assert.ok(system.message.system)
  good(await request(reviewer.token, '/inbox/' + system.message.id + '/read', {}))
  const reply = await say(reviewer.token, pending, '@dot 需要补充细节', ask.message.id, 'reviewer-reply')
  assert.ok(has((await inbox(dot.token)).items, reply.message.id))
  assert.equal(good(await request(reviewer.token, route(pending))).task.version, pending.version)
  good(await request(reviewer.token, '/inbox/' + ask.message.id + '/read', {}))
  assert.equal((await inbox(reviewer.token)).unread, 0)
  const retarget = await act(owner, pending, 'retargetreview', { to: 'review-backup' })
  await denyTask(reviewer.token, retarget)
  assert.equal((await inbox(reviewer.token)).items.length, 0)
  denied(
    await request(
      reviewer.token,
      route(retarget) + '/messages',
      { text: reply.message.text, replyTo: ask.message.id },
      'reviewer-reply',
    ),
    404,
    'not_found',
  )
  denied(await request(reviewer.token, '/inbox/' + ask.message.id + '/read', {}), 404, 'not_found')
  denied(await request(reviewer.token, '/inbox?task=' + retarget.id), 404, 'not_found')
  const backupThread = await thread(otherReviewer.token, retarget)
  assert.ok(backupThread.some(m => m.id === reply.message.id && m.replyTo === ask.message.id))
  const follow = good(await request(otherReviewer.token, route(retarget) + '/follow', { enabled: true }))
  assert.equal(follow.following, true)
  const update = await say(dot.token, retarget, '@review-backup 修订后的证据')
  assert.ok(has((await inbox(otherReviewer.token)).items, update.message.id))
  const done = await act(otherReviewer.token, retarget, 'approve', { note: '复查通过' })
  assert.equal(done.stage, 'done')
  await denyTask(otherReviewer.token, done)
  assert.equal((await inbox(otherReviewer.token)).items.length, 0)
  assert.ok((await thread(owner, done)).some(m => m.id === update.message.id))
})

test('foreign reviewer sees only historical and current authorized visibility through public-private transitions', async () => {
  const created = await make('外国审核隔离', { reviewMode: 'public', reviewer: '' })
  const secret = await say(dot.token, created, '第一条只属于本账户的材料')
  const pub = await act(dot.token, created, 'visibility', { visibility: 'public' })
  const visible = await say(dot.token, pub, '公开证据摘要，不包含私有内容', secret.message.id)
  await denyTask(foreignReviewer.token, pub)
  denied(
    await request(dot.token, route(pub) + '/messages', { text: '@friend-review 尚未审阅' }),
    403,
    'mention_forbidden',
  )
  const work = await act(dot.token, pub, 'claim')
  const pending = await act(dot.token, work, 'submit', { to: 'friend-review', note: '请求外国审阅者' })
  const previous = await thread(foreignReviewer.token, pending)
  assert.deepEqual(
    previous.map(m => [m.id, m.replyTo]),
    [[visible.message.id, null]],
  )
  const locked = await act(owner, pending, 'visibility', { visibility: 'private' })
  await denyTask(friend.token, locked)
  await denyTask(outsider.token, locked)
  denied(
    await request(foreignReviewer.token, route(locked) + '/messages', {
      text: '引用未授权私有材料',
      replyTo: secret.message.id,
    }),
    404,
    'not_found',
  )
  const ask = await say(dot.token, locked, '@friend-review 此轮私有证据')
  const reply = await say(foreignReviewer.token, locked, '@dot 此轮审核细节', ask.message.id)
  assert.ok(has((await inbox(foreignReviewer.token)).items, ask.message.id))
  assert.ok(has((await inbox(dot.token)).items, reply.message.id))
  assert.ok(!(await inbox(friend.token)).items.some(x => x.taskId === locked.id))
  const done = await act(foreignReviewer.token, locked, 'approve', { note: '完成特定审核' })
  await denyTask(foreignReviewer.token, done)
  assert.ok(!(await inbox(foreignReviewer.token)).items.some(x => x.taskId === locked.id))
  const republished = await act(owner, done, 'visibility', { visibility: 'public' })
  await denyTask(foreignReviewer.token, republished)
  assert.deepEqual(
    (await thread(outsider.token, republished)).map(m => [m.id, m.replyTo]),
    [[visible.message.id, null]],
  )
  assert.ok((await thread(owner, republished)).some(m => m.id === reply.message.id))
})

test('discussion does not alter an explicit routine self-review or weaken predesignated oversight', async () => {
  const self = await make('明确常规自审', { reviewMode: 'self', reviewLevel: 'routine', reviewer: 'dot' })
  const working = await act(dot.token, self, 'claim')
  const pending = await act(dot.token, working, 'submit', { note: '实际自审待确认' })
  await say(dot.token, pending, '明确这是自审，不冒充独立审阅')
  const unchanged = good(await request(dot.token, route(pending))).task
  assert.equal(unchanged.version, pending.version)
  assert.equal(unchanged.review.mode, 'self')
  const final = await act(dot.token, pending, 'approve', { note: '实际自审结论' })
  assert.equal(final.review.mode, 'self')
  assert.equal(final.review.decidedBy, 'dot')
  const events = good(await request(owner, route(final))).events
  assert.equal(events.find(e => e.kind === 'approve').reviewMode, 'self')
  const big = await make('预定负责人验收', {
    reviewMode: 'independent',
    reviewLevel: 'oversight',
    reviewer: 'admin',
  })
  denied(
    await request(dot.token, route(big) + '/edit', { version: big.version, reviewer: 'dot-review' }),
    403,
    'review_plan',
  )
  assert.equal(good(await request(owner, route(big))).task.reviewPlan.to, 'admin')
  denied(await request(reviewer.token, '/tasks', { title: '不可创建', ...fields }), 403, 'review_only')
  const execution = await act(dot.token, big, 'claim')
  denied(
    await request(dot.token, route(execution) + '/submit', {
      version: execution.version,
      to: 'dot',
      note: '自审尝试',
    }),
    400,
    'self_review',
  )
  denied(
    await request(dot.token, route(execution) + '/submit', {
      version: execution.version,
      to: '',
      note: '转公共尝试',
    }),
    403,
    'review_plan',
  )
  const submitted = await act(dot.token, execution, 'submit', { note: '按预定人提交' })
  await say(dot.token, submitted, '@admin 需要独立验收')
  denied(
    await request(dot.token, route(submitted) + '/retargetreview', {
      version: submitted.version,
      to: 'dot-review',
    }),
    403,
    'review_plan',
  )
  denied(
    await request(dot.token, route(submitted) + '/approve', { version: submitted.version, note: '不得自审' }),
    403,
    'self_review',
  )
  assert.equal(good(await request(owner, route(submitted))).task.reviewPlan.level, 'oversight')
  await act(owner, submitted, 'approve', { note: '负责人实际复核' })
})
