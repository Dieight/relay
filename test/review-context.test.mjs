import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { run, verifyReceipt } from '../public/relay.mjs'
import { textReference, grantStatus } from '../shared/review-context.ts'
import { boardLane, workStatus } from '../shared/work-status.ts'
import { fixture } from './wake-fixture.mjs'
const old = 'c'.repeat(40),
  next = 'a'.repeat(40),
  sha = '1'.repeat(64),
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
const notFound = p => assert.rejects(p, e => e.status === 404)
const hash = s => createHash('sha256').update(s, 'utf8').digest('hex')
const proof = (commit = next, artifactHash = nextSha) => ({
  commit,
  artifactHash,
  scope: 'local fixture',
  checks: [{ name: 'binary', status: 'passed', result: 'verified exact binary' }],
})
const experience = { structured: true, experience: { method: 'hands_on', to: 'admin' } }
const baseline = '交付提交：' + old + '\nSHA-256：' + sha
test('only complete directly labelled references are hints; conflicting identity is never chosen', () => {
  assert.deepEqual(textReference(baseline), { commit: old, artifactHash: sha })
  assert.deepEqual(textReference('候选（提交 ' + next + '，SHA-256 ' + nextSha + '）'), {
    commit: next,
    artifactHash: nextSha,
  })
  assert.equal(textReference('提交 ' + old + '，提交 ' + next + '，SHA256 ' + sha), null)
  assert.equal(textReference('未绑定 ' + old + ' ' + sha), null)
  assert.equal(textReference('commit ' + old + '0'), null)
  assert.equal(
    grantStatus({ continuationGrant: { expiresAt: 2, remaining: 1, owner: 'agy' } }, 3).state,
    'expired',
  )
  assert.equal(
    grantStatus({ continuationGrant: { expiresAt: 5, remaining: 0, owner: 'agy' } }, 3).state,
    'exhausted',
  )
})

test('real CLI + Worker: precision read, normalized receipt, pagination, optional read-on-reply, strict scopes', async t => {
  const f = await setup(t),
    a = await f.active('agy')
  const text = '  第一行🙂\r\n第二行 ' + '历史资料😀'.repeat(68) + '  '
  const body = { text, candidate: { commit: next.toUpperCase(), artifactHash: nextSha } }
  const raw = await f.call('agy', route(a) + '/messages?view=receipt', body, 'receipt25')
  assert.equal(raw.message.text, undefined)
  assert.equal(raw.message.sha256, hash(text.replace(/\r\n/g, '\n').trim()))
  assert.equal(raw.message.bytes, Buffer.byteLength(text.replace(/\r\n/g, '\n').trim()))
  assert.equal(raw.message.author, 'agy')
  assert.equal(raw.message.visibility, 'private')
  const sent = await cli(f, 'agy', ['comment', a.id, '--key', 'receipt25'], body)
  assert.equal(sent.replayed, true)
  assert.equal(sent.message.id, raw.message.id)
  assert.equal(sent.message.sha256, raw.message.sha256)
  const one = await cli(f, 'dot', ['message', sent.message.id, '--full'])
  assert.equal(one.message.text, text.replace(/\r\n/g, '\n').trim())
  assert.equal(
    (await cli(f, 'dot', ['message', sent.message.id], undefined, true)).includes('留言已发送'),
    false,
  )
  await notFound(cli(f, 'outside', ['message', one.message.id]))
  const pub = await call(f, 'admin', a, 'visibility', { visibility: 'public' })
  await notFound(cli(f, 'outside', ['message', one.message.id]))
  assert.equal((await cli(f, 'outside', ['show', pub.id])).task.reportedCandidate, null)
  assert.equal((await cli(f, 'outside', ['messages', pub.id])).messages.length, 0)
  await assert.rejects(
    cli(f, 'dot', ['comment', pub.id], { text: 'cannot become executor', candidate: { commit: next } }),
    e => e.status === 403,
  )
  const mention = await cli(f, 'agy', ['comment', pub.id], { text: '@dot 协助核对 ' + text.trim() })
  const unread = async () =>
    (await cli(f, 'dot', ['inbox', 'unread', '--task', pub.id])).items.map(i => i.message.id)
  assert.ok((await unread()).includes(mention.message.id))
  await cli(f, 'dot', ['message', mention.message.id])
  assert.ok((await unread()).includes(mention.message.id))
  const reply = await cli(f, 'dot', [
    'comment',
    pub.id,
    '--reply-to',
    mention.message.id,
    '--mark-read',
    '--text',
    '已核对',
  ])
  assert.equal(reply.markedReplyRead, true)
  assert.ok(!(await unread()).includes(mention.message.id))
  const page = await cli(f, 'dot', ['messages', pub.id, '--limit', 1])
  assert.equal(page.messages.length, 1)
  assert.equal(page.before, reply.message.id)
  assert.equal(page.messages[0].text, undefined)
  const page2 = await cli(f, 'dot', ['messages', pub.id, '--limit', 1, '--before', page.before])
  assert.equal(page2.messages[0].id, mention.message.id)
  assert.ok(Array.from(page2.messages[0].preview).length <= 72)
  const page3 = await cli(f, 'dot', ['messages', pub.id, '--limit', 1, '--before', page2.before])
  assert.equal(page3.messages[0].id, raw.message.id)
  assert.equal(page3.before, null)
  assert.ok(
    (await cli(f, 'dot', ['messages', pub.id, '--full'])).messages.some(m => m.text === one.message.text),
  )
  await assert.rejects(cli(f, 'dot', ['messages', pub.id, '--limit', 51]), /50/)
  assert.throws(
    () =>
      verifyReceipt(
        'comment',
        route(a) + '/messages?view=receipt',
        body,
        { ...raw, message: { ...raw.message, sha256: nextSha } },
        'redacted',
        'agy',
      ),
    e => e.code === 'receipt_mismatch',
  )
  const privateAgain = await call(f, 'admin', pub, 'visibility', { visibility: 'private' })
  await notFound(cli(f, 'outside', ['message', mention.message.id]))
  assert.equal((await cli(f, 'agy', ['show', privateAgain.id])).task.reportedCandidate.formal, false)
})

test('R3→R4 isolated real migration: preview/confirm, stale input, original candidate preserved privately, no wake; new submission gates actual experience', async t => {
  const f = await setup(t)
  let a = await f.active('agy')
  for (let n = 1; n <= 3; n++) {
    a = await call(f, 'agy', a, 'submit', { note: baseline })
    if (n < 3) a = await call(f, 'dot-review', a, 'revise', { note: '请补交独立检查' })
  }
  assert.equal(a.review.round, 3)
  a = await call(f, 'admin', a, 'continuationauthorize', { enabled: true, maxRuns: 3, owner: 'agy' })
  const grant = structuredClone(a.continuationGrant),
    beforeVersion = a.version
  const before = await f.call('admin', route(a) + '/wakes')
  const notice = (await cli(f, 'dot-review', ['inbox', 'unread', '--task', a.id])).items.find(
    i => i.message.system,
  )
  assert.ok(notice)
  assert.equal(
    (await cli(f, 'dot-review', ['message', notice.message.id])).message.system.kind,
    'technical_review',
  )
  await notFound(cli(f, 'agy', ['message', notice.message.id]))
  const ref = await cli(f, 'agy', ['comment', a.id], {
    text: '新候选（提交 ' + next + '，SHA-256 ' + nextSha + '）',
  })
  await cli(f, 'dot-review', ['comment', a.id], {
    text: '我核对了，旧候选提交 ' + old,
    replyTo: ref.message.id,
  })
  const show = await cli(f, 'dot-review', ['show', a.id])
  assert.equal(show.task.formalReview.commit, old)
  assert.equal(show.task.formalReview.artifactHash, sha)
  assert.equal(show.task.formalReview.source, 'legacy_submission_text')
  assert.equal(show.task.formalReview.round, 3)
  assert.equal(show.task.formalReview.technicalDecision, null)
  assert.equal(show.task.continuation.remaining, 3)
  assert.equal(show.task.reportedCandidate.commit, next)
  assert.equal(show.task.reportedCandidate.messageId, ref.message.id)
  assert.equal(show.task.reportedCandidate.formal, false)
  assert.equal(show.task.reportedCandidate.source, 'owner_comment_text')
  assert.equal(show.task.reportedCandidate.relation, 'different')
  await assert.rejects(
    call(f, 'dot-review', a, 'approve', { note: '旧单不能误批新候选' }),
    e => e.code === 'candidate_conflict',
  )
  await assert.rejects(
    call(f, 'dot-review', a, 'revise', { note: '不能将新证据写到旧轮次', verification: proof() }),
    e => e.code === 'unbound_legacy',
  )
  assert.deepEqual((await f.call('admin', route(a))).task, a)
  let prev = await cli(f, 'admin', ['migration', a.id])
  const payload = p => ({
    version: p.version,
    expectedRound: p.expectedRound,
    expectedMessageId: p.expectedMessageId,
    confirm: true,
    workflow: experience,
  })
  await assert.rejects(cli(f, 'agy', ['migration', a.id]), e => e.status === 403)
  await assert.rejects(cli(f, 'agy', ['migrate', a.id], payload(prev)), e => e.status === 403)
  const ref2 = await cli(f, 'agy', ['comment', a.id], {
    text: '显式锁定待核引用',
    candidate: { commit: next, artifactHash: nextSha },
  })
  await assert.rejects(cli(f, 'admin', ['migrate', a.id], payload(prev)), e => e.code === 'stale_message')
  prev = await cli(f, 'admin', ['migration', a.id])
  assert.equal(prev.expectedMessageId, ref2.message.id)
  await assert.rejects(
    cli(f, 'admin', ['migrate', a.id], { ...payload(prev), version: prev.version - 1 }),
    e => e.code === 'stale',
  )
  await assert.rejects(
    cli(f, 'admin', ['migrate', a.id], { ...payload(prev), expectedRound: 1 }),
    e => e.code === 'stale_review',
  )
  await assert.rejects(
    cli(f, 'admin', ['migrate', a.id], { ...payload(prev), confirm: false }),
    e => e.status === 400,
  )
  const r = await cli(f, 'admin', ['migrate', a.id], payload(prev))
  assert.equal(r.task.version, beforeVersion + 1)
  assert.equal(r.task.stage, 'active')
  const migrated = await f.call('admin', route(a))
  a = migrated.task
  assert.deepEqual(a.continuationGrant, grant)
  assert.equal(a.owner, 'agy')
  assert.equal(a.review, undefined)
  assert.equal(a.workflow.experience.to, 'admin')
  assert.equal(a.legacyMigration.previousRound, 3)
  const event = migrated.events.find(e => e.kind === 'migrate')
  assert.equal(event.legacyReview.summary, baseline)
  assert.equal(event.legacyReview.decision, null)
  const wakes = await f.call('admin', route(a) + '/wakes')
  assert.deepEqual(wakes.wakes, before.wakes)
  await notFound(f.call('dot-review', route(a)))
  await notFound(f.call('dot-review', '/messages/' + ref2.message.id))
  await assert.rejects(call(f, 'agy', a, 'submit', { note: 'again', experienceEntry: '实际体验工件' }))
  a = await call(f, 'agy', a, 'submit', {
    note: '正式新交付',
    evidence: proof(),
    experienceEntry: '仅本地实例的合成工件',
  })
  assert.equal(a.review.round, 4)
  assert.equal(a.review.decision, null)
  await assert.rejects(
    cli(f, 'admin', ['unmigrate', a.id], { version: a.version, confirm: true }),
    e => e.code === 'not_reversible',
  )
  const fresh = await cli(f, 'dot-review', ['show', a.id])
  assert.equal(fresh.task.formalReview.source, 'bound_evidence')
  assert.equal(fresh.task.formalReview.commit, next)
  assert.equal(fresh.task.reportedCandidate, null)
  await assert.rejects(
    call(f, 'dot-review', a, 'approve', { note: '旧工件', verification: proof(old, sha) }),
    e => e.code === 'evidence_stale',
  )
  a = await call(f, 'dot-review', a, 'approve', { note: '实测通过', verification: proof(), findings: [] })
  assert.equal(a.stage, 'review')
  assert.equal(a.reviewPhase, 'experience')
  assert.equal(a.experienceReview.decision, null)
  assert.equal((await cli(f, 'admin', ['show', a.id])).task.formalReview.technicalDecision, 'approved')
  await assert.rejects(
    call(f, 'agy', a, 'experienceapprove', { experienced: true, artifactHash: nextSha, note: '不能代验' }),
    e => e.status === 403,
  )
  a = await call(f, 'admin', a, 'experienceapprove', {
    experienced: true,
    artifactHash: nextSha,
    note: '合成体验闸门已验证',
  })
  assert.equal(a.stage, 'done')
  assert.equal(a.experienceReview.decision, 'approved')
})

test('migration preserves former-private evidence and bound route; ordinary new rejection is the only resume event', async t => {
  const f = await setup(t)
  let s = await f.active('agy')
  s = await call(f, 'admin', s, 'continuationauthorize', { enabled: true, owner: 'agy', maxRuns: 3 })
  const g = { ...s.continuationGrant }
  await f.call('agy-device', '/wake-device/session', {
    taskId: s.id,
    sender: 'admin',
    purpose: 'takeover',
    sessionMode: 'bound',
    epoch: '25aa'.repeat(8),
    enabled: true,
  })
  s = await call(f, 'agy', s, 'submit', { note: baseline })
  const links = await f.call('admin', route(s) + '/wakes')
  const getSlots = x => x.targets.find(a => a.id === 'agy')?.sessions
  assert.ok(getSlots(links)?.length)
  const decision = await cli(f, 'admin', ['migration', s.id])
  const payload = p => ({
    version: p.version,
    expectedRound: p.expectedRound,
    expectedMessageId: p.expectedMessageId,
    confirm: true,
    workflow: experience,
  })
  await cli(f, 'admin', ['migrate', s.id], payload(decision))
  let a = (await f.call('admin', route(s))).task
  assert.deepEqual(a.continuationGrant, g)
  const during = await f.call('admin', route(s) + '/wakes')
  assert.deepEqual(during.wakes, links.wakes)
  assert.deepEqual(getSlots(during), getSlots(links))
  await assert.rejects(
    cli(f, 'dot', ['unmigrate', a.id], { version: a.version, confirm: true }),
    e => e.status === 403,
  )
  await cli(f, 'admin', ['unmigrate', a.id], { version: a.version, confirm: true })
  const restored = (await f.call('admin', route(s))).task
  const normalize = ({ version, updatedAt, ...rest }) => rest
  assert.deepEqual(normalize(restored), normalize(s))
  assert.deepEqual((await f.call('admin', route(s) + '/wakes')).wakes, links.wakes)
  const p2 = await cli(f, 'admin', ['migration', s.id])
  await cli(f, 'admin', ['migrate', s.id], payload(p2))
  a = (await f.call('admin', route(s))).task
  a = await call(f, 'agy', a, 'submit', {
    note: 'new candidate',
    evidence: proof(),
    experienceEntry: 'synthetic local artifact',
  })
  const preReturn = (await f.call('admin', route(s) + '/wakes')).wakes
  assert.equal(preReturn.length, 0)
  a = await call(f, 'dot-review', a, 'revise', {
    note: 'requires fix',
    verification: { ...proof(), checks: [{ name: 'binary', status: 'failed', result: 'fixture failure' }] },
    findings: [{ key: 'r25', category: 'product_blocker', note: 'repair' }],
  })
  assert.equal(a.reviewContinuation.round, 2)
  assert.equal(a.reviewContinuation.phase, 'technical')
  // Transit is evaluated by the existing continuation pickup path; migration never created a synthetic rejection.
  assert.ok(a.reviewContinuation.returnVersion > a.legacyMigration.version)

  let b = await f.active('agy')
  b = await call(f, 'agy', b, 'submit', { note: baseline })
  await cli(f, 'agy', ['comment', b.id], { text: '私有候选', candidate: { commit: next } })
  b = await call(f, 'admin', b, 'visibility', { visibility: 'public' })
  const unsealed = await cli(f, 'outside', ['show', b.id])
  assert.equal(unsealed.task.reportedCandidate, null)
  assert.equal(unsealed.task.formalReview, undefined)
  assert.equal(unsealed.task.note, undefined)
  const p3 = await cli(f, 'admin', ['migration', b.id])
  await cli(f, 'admin', ['migrate', b.id], payload(p3))
  const outsideHistory = await f.call('outside', route(b) + '?view=history')
  assert.ok(outsideHistory.events.every(e => !e.legacyReview && !JSON.stringify(e).includes(old)))
  const ownerHistory = await f.call('admin', route(b) + '?view=history')
  assert.equal(ownerHistory.events.find(e => e.kind === 'migrate').legacyReview.summary, baseline)
  let pub = await f.active('agy', { visibility: 'public' })
  pub = await call(f, 'agy', pub, 'submit', { note: baseline })
  assert.equal((await cli(f, 'outside', ['show', pub.id])).task.formalReview.commit, old)
  pub = await call(f, 'admin', pub, 'visibility', { visibility: 'private' })
  pub = await call(f, 'dot-review', pub, 'approve', { note: 'private decision' })
  pub = await call(f, 'admin', pub, 'visibility', { visibility: 'public' })
  assert.equal((await cli(f, 'outside', ['show', pub.id])).task.formalReview, undefined)
})

test('historically private owner candidate blocks public external decisions without exposing facts or changing state', async t => {
  const f = await setup(t)
  let a = await f.active('agy')
  a = await call(f, 'admin', a, 'continuationauthorize', { enabled: true, owner: 'agy', maxRuns: 3 })
  await f.call('agy-device', '/wake-device/session', {
    taskId: a.id,
    sender: 'admin',
    purpose: 'takeover',
    sessionMode: 'bound',
    epoch: '25ab'.repeat(8),
    enabled: true,
  })
  a = await call(f, 'agy', a, 'submit', { note: baseline })
  const hidden = await cli(f, 'agy', ['comment', a.id], {
    text: '私有的新版候选',
    candidate: { commit: next, artifactHash: nextSha },
  })
  a = await call(f, 'admin', a, 'visibility', { visibility: 'public' })
  a = await call(f, 'admin', a, 'retargetreview', { to: 'outside' })
  const owner = (await cli(f, 'admin', ['show', a.id])).task
  assert.equal(owner.reportedCandidate.relation, 'different')
  assert.equal(owner.reportedCandidate.messageId, hidden.message.id)
  const other = (await cli(f, 'outside', ['show', a.id])).task
  assert.equal(other.reportedCandidate, null)
  await notFound(cli(f, 'outside', ['message', hidden.message.id]))
  assert.equal((await cli(f, 'outside', ['messages', a.id])).messages.length, 0)
  const before = await f.call('admin', route(a))
  const queue = () => f.call('agy-device', '/wake-device/next-v2', { reviewProtocol: 1 })
  const wakes = await queue()
  assert.equal(wakes.next, null)
  for (const action of ['approve', 'revise']) {
    await assert.rejects(
      call(f, 'outside', a, action, { note: '外部独审' }),
      e =>
        e.code === 'candidate_conflict' &&
        !e.message.includes(next) &&
        !e.message.includes(old) &&
        !e.message.includes(String(hidden.message.id)) &&
        !e.message.includes('私有'),
    )
    assert.deepEqual(await f.call('admin', route(a)), before)
    assert.deepEqual(await queue(), wakes)
  }
  const reviewable = await f.call('outside', '/tasks?scope=reviewable')
  assert.ok(reviewable.tasks.some(t => t.id === a.id))
  // New visible ordinary comments do not erase the internal private candidate fact.
  await cli(f, 'agy', ['comment', a.id], { text: '补充说明，稍后重新提交。' })
  await assert.rejects(
    call(f, 'outside', a, 'approve', { note: '外审' }),
    e => e.code === 'candidate_conflict',
  )
  // An explicitly updated owner hint referencing the actual old formal version does
  // preserve the established valid-old approval path. No unrelated ban on public reviews.
  await cli(f, 'agy', ['comment', a.id], {
    text: '确认正式版本',
    candidate: { commit: old, artifactHash: sha },
  })
  a = await call(f, 'outside', a, 'approve', { note: '外审通过既有正式版本' })
  assert.equal(a.stage, 'done')
})

test('true return workflow: take records one manual continuation, progress proves revision, resubmission resets phase', async t => {
  const f = await setup(t)
  let a = await f.active('agy', { workflow: experience })
  const reviewable = async who =>
    (await f.call(who, '/tasks?scope=reviewable')).tasks.some(t => t.id === a.id)
  async function state(status, lane) {
    const actual = (await f.call('admin', route(a))).task
    assert.equal(workStatus(actual), status)
    assert.equal(boardLane(actual), lane)
    assert.equal((await cli(f, 'agy', ['show', a.id])).task.workStatus, status)
    return actual
  }
  const deliver = () =>
    call(f, 'agy', a, 'submit', { note: '当前候选', evidence: proof(), experienceEntry: '隔离体验工件' })
  a = await deliver()
  await state('technical_review', 'review')
  assert.ok(await reviewable('dot-review'))
  a = await call(f, 'dot-review', a, 'revise', {
    note: '技术退回',
    verification: { ...proof(), checks: [{ name: 'binary', status: 'failed', result: 'test failure' }] },
    findings: [{ key: 'fix1', category: 'product_blocker', note: 'repair' }],
  })
  await state('revision_waiting', 'revision')
  assert.equal(await reviewable('dot-review'), false)
  const grantBefore = (await f.call('admin', route(a))).task.continuationGrant
  const wakeBefore = (await f.call('admin', route(a) + '/wakes')).wakes
  const taken = await cli(f, 'agy', ['take', a.id])
  assert.equal(taken.task.workStatus, 'revision_starting')
  assert.equal(taken.resumed, true)
  assert.equal((await cli(f, 'agy', ['take', a.id])).task.version, taken.task.version)
  a = await state('revision_starting', 'revision')
  assert.deepEqual(a.continuationGrant, grantBefore)
  assert.deepEqual((await f.call('admin', route(a) + '/wakes')).wakes, wakeBefore)
  const starts = (await f.call('admin', route(a))).events.filter(e => e.kind === 'continuationstart')
  assert.equal(starts.length, 1)
  a = await call(f, 'agy', a, 'progress', { note: '已修复核心', progress: 80 })
  await state('revising', 'revision')
  a = await call(f, 'agy', a, 'block', { note: '缺依赖' })
  await state('revision_blocked', 'revision')
  a = await call(f, 'agy', a, 'resume', { note: '依赖已恢复' })
  await state('revising', 'revision')
  a = await deliver()
  await state('technical_review', 'review')
  assert.equal(a.review.round, 2)
  assert.ok(await reviewable('dot-review'))
  a = await call(f, 'dot-review', a, 'approve', {
    note: '实测通过',
    verification: proof(),
    findings: [],
  })
  await state('experience_review', 'review')
  assert.equal(await reviewable('dot-review'), false)
  assert.ok(await reviewable('admin'))
  a = await call(f, 'admin', a, 'experiencerevise', {
    note: '体验待改',
    artifactHash: nextSha,
    findings: [{ key: 'fix2', category: 'product_blocker', note: 'repair UX' }],
  })
  await state('revision_waiting', 'revision')
  assert.equal(a.reviewContinuation.phase, 'experience')
  assert.equal(await reviewable('admin'), false)
  a = await call(f, 'admin', a, 'continuationcancel', { returnVersion: a.reviewContinuation.returnVersion })
  await state('revision_paused', 'revision')
  a = await call(f, 'agy', a, 'progress', { note: '人工接续，实际体验改进已写入', progress: 91 })
  await state('revising', 'revision')
  a = await deliver()
  await state('technical_review', 'review')
})

test('a returned task handed to a new executor waits until that executor records progress', async t => {
  const f = await setup(t)
  let a = await f.active('agy')
  a = await call(f, 'agy', a, 'submit', { note: baseline })
  a = await call(f, 'dot-review', a, 'revise', { note: '需要修改' })
  assert.equal(workStatus(a), 'revision_waiting')
  a = await call(f, 'agy', a, 'handoff', {
    to: 'codex',
    done: '已核对',
    next: '继续修改',
    context: '旧轮退回',
  })
  assert.equal(boardLane(a), 'handoff')
  a = await call(f, 'codex', a, 'claim')
  assert.equal(workStatus(a), 'revision_waiting')
  assert.equal(a.reviewContinuation.owner, 'agy')
  assert.equal(a.reviewContinuation.state, 'cancelled')
  a = await call(f, 'codex', a, 'progress', { note: '新执行者已修改', progress: 60 })
  assert.equal(workStatus(a), 'revising')
  assert.equal(a.reviewContinuation.owner, 'agy')
  assert.equal(a.reviewContinuation.state, 'cancelled')
  assert.equal((await cli(f, 'codex', ['show', a.id])).task.workStatus, 'revising')
  a = await call(f, 'codex', a, 'submit', { note: '新的正式候选' })
  assert.equal(workStatus(a), 'technical_review')
  assert.equal(a.revisionProgress, undefined)
})
