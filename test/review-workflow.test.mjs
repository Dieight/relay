import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fixture, random } from './wake-fixture.mjs'
import { run } from '../public/relay.mjs'
import { Delivery } from '../client/wake-receiver.mjs'
const proof = (commit = 'a'.repeat(40), hash = 'b'.repeat(64)) => ({
  commit,
  artifactHash: hash,
  scope: 'src 与实际预览',
  checks: [{ name: '构建', status: 'passed', result: '实际构建成功\n输出完整' }],
})
const verified = e => ({
  ...e,
  scope: '独立代码复核',
  checks: [{ name: '复测', status: 'passed', result: '真实核验通过' }],
})
const blocker = (key = 'mobile-overflow', category = 'product_blocker') => [
  { key, category, note: '具体阻断现象及复现条件' },
]
const workflow = { structured: true, experience: { method: 'preview', to: 'admin' } }
const entry = 'http://127.0.0.1:8791/#preview'
async function setup(t) {
  const f = await fixture()
  t.after(() => f.mf.dispose())
  return f
}
async function active(f, extra = {}) {
  return f.active('codex', { workflow, ...extra })
}
const path = t => '/tasks/' + t.id
async function bind(f, t, actor = 'codex', sender = 'admin', epoch = random()) {
  await f.call(actor + '-device', '/wake-device/session', {
    taskId: t.id,
    sender,
    purpose: 'takeover',
    sessionMode: 'bound',
    epoch,
    enabled: true,
  })
  return epoch
}
async function change(f, id, t, action, body = {}, key) {
  return (await f.call(id, path(t) + '/' + action, { version: t.version, ...body }, key)).task
}
async function submit(f, t, e = proof(), extra = {}) {
  return change(f, 'codex', t, 'submit', {
    note: '交付实际内容',
    evidence: e,
    ...(t.workflow?.experience ? { experienceEntry: entry } : {}),
    ...extra,
  })
}
async function approve(f, t, e = proof()) {
  return change(f, 'dot-review', t, 'approve', {
    note: '独立复核完成',
    verification: verified(e),
    findings: [],
  })
}
async function revise(f, t, e = proof(), findings = blocker()) {
  return change(f, 'dot-review', t, 'revise', {
    note: '需要修复',
    verification: { ...verified(e), checks: [{ name: '复测', status: 'failed', result: '发现真实阻断' }] },
    findings,
  })
}
async function experience(f, t, ok, findings = []) {
  return change(f, 'admin', t, ok ? 'experienceapprove' : 'experiencerevise', {
    note: ok ? '实际体验符合要求' : '体验发现问题',
    artifactHash: t.experienceReview.artifactHash,
    findings,
    experienced: true,
  })
}
const denied = (p, status, code) => assert.rejects(p, e => e.status === status && (!code || e.code === code))
test('technical approval and designated human experience gate are separate, evidence and audit remain bound', async t => {
  const f = await setup(t)
  let task = await active(f),
    e = proof()
  await denied(change(f, 'codex', task, 'submit', { note: 'missing evidence', experienceEntry: entry }), 400)
  task = await submit(f, task, e)
  assert.equal(task.reviewPhase, 'technical')
  assert.deepEqual(task.review.evidence, e)
  await denied(
    change(f, 'agy', task, 'approve', { note: 'not designated', verification: verified(e) }),
    403,
    'not_reviewer',
  )
  await denied(
    change(f, 'dot-review', task, 'approve', {
      note: 'wrong hash',
      verification: verified(proof(e.commit, 'c'.repeat(64))),
    }),
    409,
    'evidence_stale',
  )
  await denied(
    change(f, 'dot-review', task, 'approve', {
      note: 'blocked',
      verification: verified(e),
      findings: blocker(),
    }),
    400,
  )
  task = await approve(f, task, e)
  assert.equal(task.stage, 'review')
  assert.equal(task.reviewPhase, 'experience')
  assert.equal(task.review.decision, 'approved')
  assert.ok(task.progress < 100)
  assert.equal(task.experienceReview.to, 'admin')
  assert.equal(task.experienceReview.entry, entry)
  assert.deepEqual(task.review.verification, verified(e))
  await denied(f.call('dot-review', path(task)), 404)
  assert.ok((await f.call('admin', '/tasks?scope=reviewable')).tasks.some(x => x.id === task.id))
  assert.ok(!(await f.call('agy', '/tasks?scope=reviewable')).tasks.some(x => x.id === task.id))
  await denied(
    change(f, 'codex', task, 'experienceapprove', { note: 'not user', artifactHash: e.artifactHash }),
    403,
  )
  await denied(change(f, 'admin', task, 'approve', { note: 'old action bypass' }), 409)
  await denied(
    change(f, 'admin', task, 'experienceapprove', { note: 'wrong product', artifactHash: 'c'.repeat(64) }),
    409,
    'evidence_stale',
  )
  await denied(
    change(f, 'admin', task, 'experienceapprove', { note: '未实际体验', artifactHash: e.artifactHash }),
    400,
  )
  task = await experience(f, task, true)
  assert.equal(task.stage, 'done')
  assert.equal(task.progress, 100)
  assert.equal(task.experienceReview.decision, 'approved')
  const { events } = await f.call('admin', path(task))
  assert.equal(events[0].kind, 'experienceapprove')
  assert.equal(events[0].reviewPhase, 'experience')
  assert.equal(events[0].experienceReview.artifactHash, e.artifactHash)
  const tech = events.find(x => x.kind === 'approve')
  assert.equal(tech.reviewPhase, 'technical')
  assert.deepEqual(tech.reviewVerification, verified(e))
})
test('experience retry reuses only identical independent proof and requires real user again', async t => {
  const f = await setup(t),
    e = proof()
  let task = await active(f)
  task = await submit(f, task, e)
  task = await approve(f, task, e)
  task = await experience(f, task, false, blocker())
  assert.equal(task.stage, 'active')
  assert.equal(task.reviewContinuation.state, 'pending')
  assert.equal(task.reviewContinuation.phase, 'experience')
  assert.equal(task.review.decision, 'approved')
  await denied(
    submit(f, task, proof('c'.repeat(40), e.artifactHash), { reuseEvidence: true }),
    409,
    'evidence_stale',
  )
  await denied(
    submit(f, task, { ...e, scope: 'different scope' }, { reuseEvidence: true }),
    409,
    'evidence_stale',
  )
  await denied(
    submit(f, task, e, { reuseEvidence: true, experienceEntry: 'https://example.com/changed' }),
    409,
    'evidence_stale',
  )
  task = await submit(f, task, e, { reuseEvidence: true })
  assert.equal(task.reviewPhase, 'experience')
  assert.equal(task.review.reusedFromRound, 1)
  assert.equal(task.review.decidedBy, 'dot-review')
  assert.equal(task.experienceReview.round, 2)
  assert.equal(task.experienceReview.decision, null)
  task = await experience(f, task, true)
  assert.equal(task.stage, 'done')
  const ev = (await f.call('admin', path(task))).events.find(x => x.kind === 'submit' && x.reviewRound === 2)
  assert.equal(ev.reusedFromRound, 1)
  let next = await active(f)
  next = await submit(f, next, e)
  next = await approve(f, next, e)
  next = await experience(f, next, false, blocker())
  next = await change(f, 'admin', next, 'edit', { goal: '已改变验收范围' })
  await denied(submit(f, next, e, { reuseEvidence: true }), 409, 'evidence_stale')
})
test('technical-only structured review and legacy records complete safely; experience role cannot become executor/reviewer', async t => {
  const f = await setup(t),
    e = proof()
  await denied(
    f.call('codex', '/tasks', {
      title: 'bad',
      goal: 'g',
      constraints: 'c',
      acceptance: 'a',
      workflow: { structured: true, experience: { method: 'preview', to: 'agy' } },
    }),
    403,
    'experience_reviewer',
  )
  let task = await active(f, { workflow: { structured: true } })
  task = await submit(f, task, e)
  task = await approve(f, task, e)
  assert.equal(task.stage, 'done')
  assert.equal(task.experienceReview, undefined)
  let legacy = await f.active()
  legacy = await change(f, 'codex', legacy, 'submit', { note: 'legacy protocol' })
  legacy = await change(f, 'dot-review', legacy, 'approve', { note: 'legacy verified' })
  assert.equal(legacy.stage, 'done')
  assert.equal(legacy.workflow, undefined)
})
test('repeated same blockers require diagnosis and prevent automatic continuation while preserving immutable history', async t => {
  const f = await setup(t),
    e = proof()
  let task = await active(f)
  task = await change(f, 'admin', task, 'continuationauthorize', {
    enabled: true,
    owner: 'codex',
    maxRuns: 3,
  })
  task = await submit(f, task, e)
  await denied(
    change(f, 'dot-review', task, 'revise', {
      note: 'suggestion only',
      verification: verified(e),
      findings: blocker('hint', 'suggestion'),
    }),
    400,
  )
  task = await revise(f, task, e)
  assert.equal(task.reviewIssues[0].count, 1)
  assert.equal(task.reviewContinuation.diagnostic, false)
  const e2 = proof('c'.repeat(40), 'd'.repeat(64))
  task = await submit(f, task, e2)
  task = await revise(f, task, e2)
  assert.equal(task.reviewIssues[0].count, 2)
  assert.equal(task.reviewContinuation.diagnostic, true)
  await denied(
    change(f, 'codex', task, 'continuationstart', {
      returnVersion: task.reviewContinuation.returnVersion,
      automatic: true,
    }),
    403,
    'continuation_forbidden',
  )
  assert.equal((await f.call('codex-device', '/wake-device/next-v2', { reviewProtocol: 1 })).next, null)
  await denied(submit(f, task, e2), 400)
  task = await submit(f, task, e2, { diagnosis: '独立复现同一溢出；定位尺寸计算与回归边界' })
  assert.match(task.review.diagnosis, /独立复现/)
})
test('authorized native continuation is durable offline, old receiver cannot launch, duplicate start and stale grant fail closed', async t => {
  const f = await setup(t),
    e = proof()
  let task = await active(f)
  task = await submit(f, task, e)
  task = await revise(f, task, e)
  assert.equal(task.reviewContinuation.state, 'pending')
  assert.equal((await f.call('codex-device', '/wake-device/next-v2', { reviewProtocol: 1 })).next, null)
  await denied(
    change(f, 'codex', task, 'continuationauthorize', { enabled: true, owner: 'codex' }),
    403,
    'admin_only',
  )
  task = await change(f, 'admin', task, 'continuationauthorize', {
    enabled: true,
    owner: 'codex',
    maxRuns: 1,
  })
  const wait = await f.call('codex-device', '/wake-device/next-v2', { reviewProtocol: 1 })
  assert.equal(wait.next, null)
  assert.deepEqual(wait.awaitingSession, [task.id])
  assert.equal((await f.call('admin', path(task) + '/wakes')).continuationNeedsSession, true)
  const epoch = await bind(f, task)
  const queued = (await f.call('codex', '/tasks?scope=continuations')).tasks.find(x => x.id === task.id)
  assert.equal(queued.reviewContinuation.state, 'pending')
  assert.equal((await f.call('codex-device', '/wake-device/next')).next, null)
  const next = (await f.call('codex-device', '/wake-device/next-v2', { reviewProtocol: 1 })).next
  assert.ok(next)
  assert.equal((await f.call('codex-device', '/wake-device/next-v2', { reviewProtocol: 1 })).next, next)
  assert.equal((await f.call('codex-device', '/wake-device/next')).next, null)
  await denied(
    f.call('codex-device', '/wake-device/' + next + '/start', { run: random(), sessionProtocol: 1 }),
    409,
    'continuation_protocol',
  )
  const runId = random()
  const started = await f.call('codex-device', '/wake-device/' + next + '/start', {
    run: runId,
    reviewProtocol: 1,
    sessionProtocol: 1,
  })
  assert.equal(started.wake.continuation.returnVersion, task.reviewContinuation.returnVersion)
  assert.equal(started.wake.sessionMode, 'bound')
  assert.equal(started.wake.sessionEpoch, epoch)
  assert.equal(started.task.owner, 'codex')
  assert.equal(started.task.reviewContinuation.state, 'running')
  assert.equal(started.wake.claimVersion, task.version + 1)
  const replay = await f.call('codex-device', '/wake-device/' + next + '/start', {
    run: runId,
    reviewProtocol: 1,
    sessionProtocol: 1,
  })
  assert.equal(replay.wake.id, next)
  await denied(
    f.call('codex-device', '/wake-device/' + next + '/start', {
      run: random(),
      reviewProtocol: 1,
      sessionProtocol: 1,
    }),
    409,
  )
  await f.call('codex-device', '/wake-device/' + next + '/finish', {
    run: runId,
    ok: true,
    result: '本机合成回执',
  })
  task = (await f.call('codex', path(task))).task
  assert.equal(task.owner, 'codex')
  assert.equal(task.reviewContinuation.state, 'continued')
  assert.equal(task.continuationGrant.remaining, 0)
  assert.equal((await f.call('codex-device', '/wake-device/next-v2', { reviewProtocol: 1 })).next, null)
  const ev = (await f.call('admin', path(task))).events
  assert.equal(ev.filter(e => e.kind === 'continuationstart').length, 1)
  assert.equal(ev.filter(e => e.kind === 'claim').length, 1)
})
test('actual Delivery opts into protocol only on capable receiver and reconnect starts one mock model', async t => {
  const f = await setup(t),
    e = proof()
  let task = await active(f)
  task = await change(f, 'admin', task, 'continuationauthorize', {
    enabled: true,
    owner: 'codex',
    maxRuns: 1,
  })
  const epoch = await bind(f, task)
  task = await submit(f, task, e)
  assert.equal((await f.call('codex-device', '/wake-device/session/' + task.id)).sessions[0].epoch, epoch)
  task = await revise(f, task, e)
  let saved = null,
    calls = 0
  const make = () =>
    new Delivery({
      actor: 'codex',
      continuationProtocol: 1,
      call: (p, b) => f.call('codex-device', '/wake-device' + p, b),
      read: () => saved,
      write: r => (saved = r),
      clear: () => (saved = null),
      report: () => {},
      invoke: async (job, signal, confirm) => {
        calls++
        assert.equal(job.wake.continuation.returnVersion, task.reviewContinuation.returnVersion)
        assert.equal(job.wake.sessionEpoch, epoch)
        assert.equal(job.wake.sessionMode, 'bound')
        assert.equal(await confirm(), true)
        return { ok: true, result: '仅合成模型回执' }
      },
    })
  const device = make()
  await Promise.all([device.signal(), device.signal(), device.signal()])
  await make().signal()
  assert.equal(calls, 1)
  assert.equal(saved, null)
  assert.equal((await f.call('codex', path(task))).task.reviewContinuation.state, 'continued')
})
test('revocation of pending delivery, explicit owner cancel, cross-account private access and manual recovery', async t => {
  const f = await setup(t),
    e = proof()
  let task = await active(f)
  task = await change(f, 'admin', task, 'continuationauthorize', { enabled: true, owner: 'codex' })
  await bind(f, task)
  task = await submit(f, task, e)
  task = await revise(f, task, e)
  const next = (await f.call('codex-device', '/wake-device/next-v2', { reviewProtocol: 1 })).next
  assert.ok(next)
  task = await change(f, 'admin', task, 'continuationauthorize', { enabled: false })
  await denied(
    f.call('codex-device', '/wake-device/' + next + '/start', {
      run: random(),
      reviewProtocol: 1,
      sessionProtocol: 1,
    }),
    409,
  )
  assert.equal((await f.call('codex-device', '/wake-device/next-v2', { reviewProtocol: 1 })).next, null)
  assert.equal(task.reviewContinuation.state, 'pending')
  await denied(f.call('outside', path(task)), 404)
  await denied(
    change(f, 'agy', task, 'continuationstart', { returnVersion: task.reviewContinuation.returnVersion }),
    403,
  )
  task = await change(f, 'codex', task, 'continuationstart', {
    returnVersion: task.reviewContinuation.returnVersion,
  })
  assert.equal(task.reviewContinuation.state, 'running')
  await denied(
    change(f, 'codex', task, 'continuationstart', { returnVersion: task.reviewContinuation.returnVersion }),
    409,
  )
  task = await change(f, 'admin', task, 'continuationcancel', {
    returnVersion: task.reviewContinuation.returnVersion,
  })
  assert.equal(task.reviewContinuation.state, 'cancelled')
})
test('CLI structured nested JSON transport checks real receipts and rejects old protocol before write', async t => {
  const f = await setup(t)
  let task = await active(f),
    e = proof()
  const invoke = async (id, args, body) => {
    let value
    await run([...args, '--stdin', '--json'], () => id, 'test', {
      input: Readable.from([JSON.stringify(body)]),
      send: f.call,
      write: x => (value = JSON.parse(x)),
    })
    return value.task
  }
  task = await invoke('codex', ['submit', String(task.id)], {
    version: task.version,
    note: '交付',
    evidence: e,
    experienceEntry: entry,
  })
  task = await invoke('dot-review', ['approve', String(task.id)], {
    version: task.version,
    note: '验证通过',
    verification: verified(e),
    findings: [],
  })
  task = await invoke('admin', ['experienceapprove', String(task.id)], {
    version: task.version,
    note: '体验通过',
    artifactHash: e.artifactHash,
    findings: [],
    experienced: true,
  })
  assert.equal(task.stage, 'done')
  let sent = 0
  await assert.rejects(
    run(['submit', '2', '--stdin'], () => 'codex', 'test', {
      input: Readable.from([JSON.stringify({ version: 1, note: 'x', evidence: e })]),
      send: async (_, p, b) => {
        if (b) sent++
        return { capabilities: { reviewPlan: true } }
      },
    }),
    /尚不支持/,
  )
  assert.equal(sent, 0)
})

test('rotating a paired receiver revokes outstanding continuation authority without losing the pending task', async t => {
  const f = await setup(t),
    e = proof()
  let task = await active(f)
  task = await change(f, 'admin', task, 'continuationauthorize', { enabled: true, owner: 'codex' })
  await bind(f, task)
  task = await submit(f, task, e)
  task = await revise(f, task, e)
  const job = (await f.call('codex-device', '/wake-device/next-v2', { reviewProtocol: 1 })).next
  assert.ok(job)
  const oldKey = f.token['codex-device']
  await f.pair('codex', true)
  await denied(f.call(oldKey, '/wake-device/next-v2', { reviewProtocol: 1 }), 401)
  task = (await f.call('codex', path(task))).task
  assert.equal(task.reviewContinuation.state, 'pending')
  assert.ok(!task.continuationGrant)
  assert.equal((await f.call('codex-device', '/wake-device/next-v2', { reviewProtocol: 1 })).next, null)
  await denied(
    f.call('codex-device', '/wake-device/' + job + '/start', {
      run: random(),
      reviewProtocol: 1,
      sessionProtocol: 1,
    }),
    409,
  )
})

test('directed review inbox is durable, idempotent, separate from discussion and correctly revoked', async t => {
  const f = await setup(t),
    e = proof()
  let task = await active(f)
  const firstBody = { version: task.version, note: '提交', evidence: e, experienceEntry: entry }
  const key = random()
  const original = (await f.call('codex', path(task) + '/submit', firstBody, key)).task
  assert.equal((await f.call('codex', path(task) + '/submit', firstBody, key)).task.version, original.version)
  task = original
  const inbox = async actor => f.call(actor, '/inbox?task=' + task.id + '&unread=true')
  let notice = (await inbox('dot-review')).items
  assert.equal(notice.length, 1)
  assert.equal(notice[0].reason, 'technical_review')
  assert.equal(notice[0].message.system.round, 1)
  assert.equal((await f.call('dot-review', path(task) + '/messages')).messages.length, 0)
  await denied(
    f.call('dot-review', path(task) + '/messages', { text: '不应回复通知', replyTo: notice[0].message.id }),
    404,
  )
  await f.call('dot-review', '/inbox/' + notice[0].message.id + '/read', {})
  assert.equal((await inbox('dot-review')).scopeUnread, 0)
  task = await revise(f, task, e)
  assert.equal((await inbox('codex')).items[0].reason, 'review_return')
  assert.equal((await f.call('dot-review', '/inbox')).items.length, 0)
  task = await submit(f, task, e)
  notice = (await inbox('dot-review')).items
  assert.equal(notice.length, 1)
  assert.equal(notice[0].message.system.round, 2)
  task = await approve(f, task, e)
  assert.equal((await f.call('dot-review', '/inbox')).scopeUnread, 0)
  assert.equal((await inbox('admin')).items[0].reason, 'experience_review')
  task = await experience(f, task, false, blocker('copy', 'test_blocker'))
  const returns = (await inbox('codex')).items.filter(x => x.reason === 'review_return')
  assert.deepEqual(
    returns.map(x => [x.message.system.round, x.message.system.phase]),
    [
      [2, 'experience'],
      [1, 'technical'],
    ],
  )
  await denied(f.call('outside', '/inbox?task=' + task.id), 404)
  assert.equal((await f.call('codex', path(task) + '/messages')).messages.length, 0)
})

test('real AGY original bound execution survives both review phases, ambiguous or revoked scope stays pending', async t => {
  const f = await setup(t),
    e = proof()
  let task = await f.active('agy', { workflow })
  const epoch = await bind(f, task, 'agy')
  task = await change(f, 'admin', task, 'continuationauthorize', { enabled: true, owner: 'agy', maxRuns: 2 })
  task = await change(f, 'agy', task, 'submit', { note: '提交', evidence: e, experienceEntry: entry })
  assert.equal((await f.call('agy-device', '/wake-device/session/' + task.id)).sessions[0].epoch, epoch)
  task = await approve(f, task, e)
  assert.equal((await f.call('agy-device', '/wake-device/session/' + task.id)).sessions[0].epoch, epoch)
  task = await experience(f, task, false, blocker('test', 'test_blocker'))
  const second = await bind(f, task, 'agy', 'codex')
  let next = await f.call('agy-device', '/wake-device/next-v2', { reviewProtocol: 1 })
  assert.equal(next.next, null)
  assert.deepEqual(next.awaitingSession, [task.id])
  await f.call('agy-device', '/wake-device/session', {
    taskId: task.id,
    sender: 'codex',
    purpose: 'takeover',
    sessionMode: 'bound',
    epoch: second,
    enabled: false,
  })
  next = await f.call('agy-device', '/wake-device/next-v2', { reviewProtocol: 1 })
  assert.ok(next.next)
  const wake = (await f.call('admin', '/wakes/' + next.next)).wake
  assert.equal(wake.sessionEpoch, epoch)
  assert.equal(wake.sessionMode, 'bound')
  assert.equal(wake.sender, 'admin')
  await f.call('agy-device', '/wake-device/session', {
    taskId: task.id,
    sender: 'admin',
    purpose: 'takeover',
    sessionMode: 'bound',
    epoch,
    enabled: false,
  })
  await denied(
    f.call('agy-device', '/wake-device/' + wake.id + '/start', {
      run: random(),
      reviewProtocol: 1,
      sessionProtocol: 1,
    }),
    409,
  )
  assert.equal((await f.call('agy-device', '/wake-device/next-v2', { reviewProtocol: 1 })).next, null)
  assert.equal((await f.call('agy', path(task))).task.reviewContinuation.state, 'pending')
})

test('real Git only-test change carries eligible check as candidate; independent confirmation and current affected check required', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-selective-test-'))
  const child = (cmd, args, allowFail = false) => {
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const r = spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', windowsHide: true, env })
    if (!allowFail) assert.equal(r.status, 0, r.stderr)
    return r
  }
  const git = (...args) => child('git', args).stdout.trim(),
    save = (p, v) => writeFileSync(join(dir, p), v),
    hash = p =>
      createHash('sha256')
        .update(readFileSync(join(dir, p)))
        .digest('hex')
  git('init', '-q')
  save('product.html', '<button>Start</button>\n')
  const script = (label, expr) =>
    'import test from "node:test";import assert from "node:assert/strict";import {readFileSync} from "node:fs";test(' +
    JSON.stringify(label) +
    ',()=>assert.ok(readFileSync("product.html","utf8").includes(' +
    JSON.stringify(expr) +
    ')));\n'
  save('layout.test.mjs', script('layout', '<button>'))
  save('label.test.mjs', script('label', '>Go<'))
  function inspect() {
    git('add', '--', 'product.html', 'layout.test.mjs', 'label.test.mjs')
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@local.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'fixture',
    )
    return {
      commit: git('rev-parse', 'HEAD'),
      artifactHash: hash('product.html'),
      scope: 'UI smoke, layout and button labels',
      checks: ['layout', 'label'].map(name => ({
        name,
        status:
          child(process.execPath, ['--test', name + '.test.mjs'], true).status === 0 ? 'passed' : 'failed',
        result: '真实 Node 测试退出结果',
        scope: name + ' 产品与测试脚本',
        inputs: [
          { path: name + '.test.mjs', sha256: hash(name + '.test.mjs') },
          { path: 'product.html', sha256: hash('product.html') },
        ],
      })),
    }
  }
  const a = inspect()
  save('label.test.mjs', script('label', '>Start<'))
  const b = inspect()
  assert.equal(git('diff', '--name-only', a.commit, b.commit), 'label.test.mjs')
  assert.equal(a.artifactHash, b.artifactHash)
  assert.deepEqual(a.checks[0], b.checks[0])
  assert.deepEqual(
    a.checks.map(c => c.status),
    ['passed', 'failed'],
  )
  assert.deepEqual(
    b.checks.map(c => c.status),
    ['passed', 'passed'],
  )
  const f = await setup(t)
  let task = await active(f, { workflow: { structured: true } })
  task = await submit(f, task, a)
  task = await change(f, 'dot-review', task, 'revise', {
    note: '只修 label 测试',
    verification: a,
    findings: blocker('test-label', 'test_blocker'),
  })
  task = await submit(f, task, b)
  assert.equal(task.reviewPhase, 'technical')
  assert.equal(task.review.verification, undefined)
  assert.deepEqual(
    task.review.reuseCandidates.map(c => c.name),
    ['layout'],
  )
  const candidate = task.review.reuseCandidates[0]
  assert.deepEqual(
    task.review.reuseExpectedChanges.map(c => c.path),
    ['label.test.mjs'],
  )
  assert.equal(candidate.sourceRound, 1)
  assert.equal(candidate.verifiedBy, 'dot-review')
  assert.equal(candidate.commit, a.commit)
  assert.equal(candidate.artifactHash, a.artifactHash)
  assert.deepEqual(candidate.check.inputs, a.checks[0].inputs)
  const v = { ...b, checks: [b.checks[1]] },
    body = {
      note: '当前实测 label；layout 实际核对后继承',
      verification: v,
      findings: [],
      inheritChecks: ['layout'],
      changeReview: 'git diff --name-only 仅 label.test.mjs，产品及 layout 测试文件哈希逐项核对一致',
      confirmInputs: true,
      changes: [
        { path: 'label.test.mjs', before: a.checks[1].inputs[0].sha256, after: b.checks[1].inputs[0].sha256 },
      ],
    }
  await denied(change(f, 'dot-review', task, 'approve', { ...body, confirmInputs: false }), 400)
  await denied(change(f, 'dot-review', task, 'approve', { ...body, changes: [] }), 409, 'evidence_stale')
  await denied(
    change(f, 'dot-review', task, 'approve', {
      ...body,
      changes: [{ path: 'unknown.test.mjs', before: 'c'.repeat(64), after: 'd'.repeat(64) }],
    }),
    409,
    'evidence_stale',
  )
  await denied(
    change(f, 'dot-review', task, 'approve', {
      ...body,
      changes: [{ path: 'layout.test.mjs', before: a.checks[0].inputs[0].sha256, after: 'f'.repeat(64) }],
    }),
    409,
    'evidence_stale',
  )
  await denied(
    change(f, 'dot-review', task, 'approve', { ...body, inheritChecks: ['label'] }),
    409,
    'evidence_stale',
  )
  await denied(
    change(f, 'dot-review', task, 'approve', {
      ...body,
      verification: {
        ...b,
        checks: [{ ...b.checks[1], inputs: [{ path: 'product.html', sha256: b.artifactHash }] }],
      },
    }),
    409,
    'evidence_coverage',
  )
  const noClaim = { ...body }
  delete noClaim.inheritChecks
  delete noClaim.changeReview
  delete noClaim.confirmInputs
  delete noClaim.changes
  await denied(change(f, 'dot-review', task, 'approve', noClaim), 409, 'evidence_coverage')
  let receipt
  await run(['approve', String(task.id), '--stdin', '--json', '--full'], () => 'dot-review', 'test', {
    input: Readable.from([JSON.stringify({ version: task.version, ...body })]),
    send: f.call,
    write: x => (receipt = JSON.parse(x)),
  })
  task = receipt.task
  assert.equal(task.stage, 'done')
  assert.equal(task.review.inheritedChecks[0].confirmedBy, 'dot-review')
  assert.equal(task.review.inheritedChecks[0].sourceRound, 1)
  assert.deepEqual(
    task.review.verification.checks.map(c => c.name),
    ['label'],
  )
  const ev = (await f.call('admin', path(task))).events.find(e => e.kind === 'approve')
  assert.equal(ev.inheritedChecks[0].commit, a.commit)
})

test('actual previously launched persistent handoff resumes the same epoch and sender, never a new first session', async t => {
  const f = await setup(t),
    e = proof()
  let task = await active(f)
  const sent = await f.call('codex', path(task) + '/handoff-wake', {
    version: task.version,
    to: 'agy',
    done: '准备交接',
    next: '继续任务',
    context: '隔离工作',
    sessionMode: 'persistent',
  })
  const first = sent.wake
  assert.equal(first.sessionMode, 'persistent')
  assert.equal(first.sessionFirst, first.id)
  await f.call('admin', path(task) + '/wake-authorization', {
    version: sent.task.version,
    to: 'agy',
    enabled: true,
  })
  const run1 = random()
  await f.call('agy-device', '/wake-device/' + first.id + '/start', { run: run1, sessionProtocol: 1 })
  await f.call('agy-device', '/wake-device/' + first.id + '/finish', {
    run: run1,
    ok: true,
    result: '合成持久会话回执',
  })
  task = (await f.call('agy', path(task))).task
  task = await change(f, 'admin', task, 'continuationauthorize', { enabled: true, owner: 'agy' })
  task = await change(f, 'agy', task, 'submit', { note: '实际交付', evidence: e, experienceEntry: entry })
  task = await approve(f, task, e)
  task = await experience(f, task, false, blocker('test', 'test_blocker'))
  const next = (await f.call('agy-device', '/wake-device/next-v2', { reviewProtocol: 1 })).next
  assert.ok(next)
  const run2 = random(),
    job = await f.call('agy-device', '/wake-device/' + next + '/start', {
      run: run2,
      sessionProtocol: 1,
      reviewProtocol: 1,
    })
  assert.equal(job.wake.sessionMode, 'persistent')
  assert.equal(job.wake.sessionEpoch, first.sessionEpoch)
  assert.equal(job.wake.sessionFirst, first.id)
  assert.equal(job.wake.sender, 'codex')
  assert.notEqual(job.wake.id, first.id)
  await f.call('agy-device', '/wake-device/' + next + '/finish', {
    run: run2,
    ok: true,
    result: '原会话模拟接续完成',
  })
  assert.equal((await f.call('agy', path(task))).task.reviewContinuation.state, 'continued')
})
