import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID, createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { run } from '../public/relay.mjs'
import { registerCurrent } from '../client/current-session.mjs'
import { verifyCaller, verifyProvider, records } from '../client/wake-sessions.mjs'
import { continuationContext, invoke, promptFor, clearMaterial } from '../client/wake-model.mjs'
import { Delivery } from '../client/wake-receiver.mjs'
import { fixture, random } from './wake-fixture.mjs'
import { deliverNotice, toastData } from '../client/notices.mjs'

const setup = async t => {
  const f = await fixture()
  t.after(() => f.mf.dispose())
  return f
}
const rootFor = t => {
  const base = realpathSync(homedir())
  const root = realpathSync(mkdtempSync(join(base, '.relay-compact-test-')))
  assert.ok(root.startsWith(join(base, '.relay-compact-test-')))
  t.after(() => {
    assert.ok(root.startsWith(join(base, '.relay-compact-test-')))
    rmSync(root, { recursive: true, force: true })
  })
  return root
}
const description = {
  title: '合成测试',
  project: 'Isolated',
  goal: '目标正文',
  constraints: '界限正文',
  acceptance: '验收正文',
  workflow: { structured: true },
  reviewMode: 'independent',
  reviewer: 'dot-review',
  to: 'codex',
}
const create = async (f, fields = {}) => (await f.call('dot', '/tasks', { ...description, ...fields })).task
const path = t => '/tasks/' + t.id
const command = async (f, actor, args, opts = {}) => {
  let output
  await run([...args.map(String), '--json'], () => actor, actor + '-task', {
    actor,
    send: f.call,
    write: s => (output = JSON.parse(s)),
    ...opts,
  })
  return output
}
const evidence = {
  commit: 'a'.repeat(40),
  artifactHash: 'b'.repeat(64),
  scope: 'synthetic',
  checks: [{ name: 'test', status: 'passed', result: 'evidence-only' }],
}
const change = async (f, actor, t, action, fields = {}) =>
  (await f.call(actor, path(t) + '/' + action, { version: t.version, ...fields })).task
const submit = (f, t) =>
  change(f, t.owner, t, 'submit', {
    note: 'candidate',
    evidence,
    ...(t.workflow?.experience ? { experienceEntry: 'http://127.0.0.1:7999/preview' } : {}),
  })
const approve = (f, t) =>
  change(f, 'dot-review', t, 'approve', { note: 'technical pass', verification: evidence, findings: [] })
const revise = (f, t) =>
  change(f, 'dot-review', t, 'revise', {
    note: 'per-round only',
    verification: {
      ...evidence,
      checks: [{ name: 'test', status: 'failed', result: 'verification failure' }],
    },
    findings: [{ key: 'crash', category: 'product_blocker', note: 'repair this case' }],
  })
const claim = (f, t) => change(f, 'codex', t, 'claim')
const device =
  (f, actor = 'codex') =>
  (p, b) =>
    f.call(actor + '-device', '/wake-device' + p, b)
const protocol = { compactProtocol: 1, reviewProtocol: 1, sessionProtocol: 1 }
const directed = (f, t, key = random()) =>
  f.call('admin', path(t) + '/wake-start', { version: t.version, to: t.target, confirm: true }, key)
const policy = async f =>
  f.call('admin', '/continuation-defaults', {
    owner: 'codex',
    project: description.project,
    enabled: true,
    maxRuns: 3,
    revision: 0,
  })

test('take checks caller before claim, resumes exactly, selects verbatim instructions and separates full receipts', async t => {
  const f = await setup(t),
    cli = (args, opts) => command(f, 'codex', args, opts)
  const raw = '  原始文本\r\n "字" 😀\n  '
  const a = await create(f, { fullPrompt: raw })
  await assert.rejects(cli(['take', a.id], { actor: 'agy' }), /身份/)
  const first = await cli(['take', a.id])
  assert.equal(first.task.fullPrompt, raw)
  assert.ok(first.seq > 0 && !first.task.goal && !first.events && first.ok)
  assert.equal(first.inbox.unread, 0)
  const next = await cli(['take', a.id])
  assert.ok(next.resumed && next.task.version === first.task.version)
  const expanded = await cli(['show', a.id, '--full'])
  assert.equal(expanded.task.goal, description.goal)
  assert.equal(expanded.events.length, 2)
  assert.equal((await cli(['show', a.id, '--section', 'fullPrompt'])).fullPrompt, raw)
  assert.equal((await cli(['show', a.id, '--section', 'sections'])).constraints, description.constraints)
  assert.equal((await cli(['show', a.id, '--section', 'history'])).events[0].seq, first.seq)
  assert.equal((await cli(['show', a.id])).events, undefined)
  assert.equal((await cli(['mine'])).tasks[0].brief, undefined)
  const second = await create(f)
  const accepted = await cli(['take', '--another'])
  assert.equal(accepted.task.id, second.id)
  for (const k of ['goal', 'constraints', 'acceptance']) assert.equal(accepted.task[k], description[k])
  assert.ok(!accepted.task.fullPrompt && !accepted.task.brief)
  const args = [
    'progress',
    a.id,
    '--version',
    first.task.version,
    '--note',
    '多行\n"说明"',
    '--progress',
    40,
    '--key',
    'progress_1',
  ]
  const result = await cli(args)
  assert.ok(result.seq > first.seq && !result.task.note && result.task.progress === 40)
  assert.ok((await cli(args)).replayed)
  await assert.rejects(cli([...args.slice(0, -1), 'other']), e => e.status === 409)
  assert.deepEqual(await cli(['show', a.id, '--section', 'note']), { note: '多行\n"说明"' })
  await assert.rejects(cli(['show', a.id, '--section', 'bad']), /章节/)
})

test('patrol advances by visible change, folds repeated updates, returns unread ids without history or bodies', async t => {
  const f = await setup(t),
    a = await claim(f, await create(f))
  const first = await f.call('codex', '/patrol')
  const url = '/patrol?after=' + first.cursor
  assert.equal((await f.call('codex', url)).changes.length, 0)
  await f.call('agy', path(a) + '/messages', { text: '@codex private text' })
  const inbox = await f.call('codex', url)
  assert.equal(inbox.changes.length, 0)
  assert.equal(inbox.items[0].taskId, a.id)
  assert.ok(!JSON.stringify(inbox).includes('private text'))
  let current = a
  for (let k = 0; k < 3; k++)
    current = await change(f, 'codex', current, 'progress', { note: 'secret ' + k, progress: k })
  const delta = await f.call('codex', url)
  assert.equal(delta.changes.length, 1)
  assert.equal(delta.changes[0].version, current.version)
  assert.ok(delta.cursor > first.cursor && !JSON.stringify(delta).includes('secret'))
  assert.equal((await f.call('outside', '/patrol')).changes.length, 0)
  assert.equal((await f.call('dot-review', '/patrol')).changes.length, 0)
  assert.equal((await f.call('codex', url)).unread, 1)
  await f.call('codex', '/inbox/' + inbox.items[0].id + '/read', {})
  assert.equal((await f.call('codex', url)).unread, 0)
})

test('feedback is pinned to current decision, does not drift with progress, leak delivery or reuse another phase', async t => {
  const f = await setup(t),
    a = await claim(
      f,
      await create(f, { workflow: { structured: true, experience: { method: 'preview', to: 'admin' } } }),
    )
  const sent = await submit(f, a)
  const cli = args => command(f, 'codex', args)
  const result = await revise(f, sent)
  await change(f, 'codex', result, 'progress', { note: 'unrelated progress' })
  const data = await cli(['feedback', a.id, '--round', 1, '--return-version', result.version])
  assert.deepEqual(data, {
    round: 1,
    phase: 'technical',
    decision: 'changes',
    feedback: 'per-round only',
    returnVersion: result.version,
    findings: result.review.findings,
  })
  assert.ok(!JSON.stringify(data).includes('evidence-only'))
  await assert.rejects(cli(['feedback', a.id, '--round', 2]), e => e.code === 'stale_review')
  await assert.rejects(f.call('dot-review', path(a) + '/feedback'), e => e.status === 404)
  await assert.rejects(f.call('outside', path(a) + '/feedback'), e => e.status === 404)
  const second = await submit(f, (await f.call('codex', path(a))).task)
  await assert.rejects(cli(['feedback', a.id]), e => e.code === 'no_decision')
  const passed = await approve(f, second)
  assert.equal((await cli(['feedback', a.id])).feedback, 'technical pass')
  const x = await change(f, 'admin', passed, 'experiencerevise', {
    note: 'visual change',
    artifactHash: evidence.artifactHash,
    findings: [{ key: 'theme', category: 'product_blocker', note: 'contrast' }],
  })
  assert.equal((await cli(['feedback', a.id, '--return-version', x.version])).phase, 'experience')
  await assert.rejects(
    cli(['feedback', a.id, '--return-version', result.version]),
    e => e.code === 'stale_review',
  )
  assert.equal((await cli(['show', a.id, '--section', 'delivery'])).summary, 'candidate')
})

test('directed admin startup has one grant/recipient/claim, private history, rejects old clients and wrong target', async t => {
  const f = await setup(t),
    d = device(f)
  await policy(f)
  const a = await create(f)
  const route = path(a) + '/wake-start',
    body = { version: 1, to: 'codex', confirm: true }
  for (const actor of ['dot', 'agy', 'codex', 'outside', 'dot-review'])
    await assert.rejects(f.call(actor, route, body), e => [403, 404].includes(e.status))
  for (const bad of [{ to: 'agy' }, { confirm: false }, { version: 99 }, { sessionId: 'no' }])
    await assert.rejects(f.call('admin', route, { ...body, ...bad }))
  const jobs = await Promise.all(Array.from({ length: 4 }, () => directed(f, a, 'start-once')))
  assert.equal(new Set(jobs.map(x => x.wake.id)).size, 1)
  const w = jobs[0].wake
  assert.ok(w.directedStart && w.state === 'queued')
  await assert.rejects(directed(f, a))
  assert.equal((await d('/next')).next, null)
  assert.equal((await d('/next-v2', { reviewProtocol: 1 })).next, null)
  assert.equal((await d('/next-v2', protocol)).next, w.id)
  await assert.rejects(
    d('/' + w.id + '/start', { run: random(), reviewProtocol: 1, sessionProtocol: 1 }),
    e => e.code === 'directed_protocol',
  )
  const run = random(),
    request = () => d('/' + w.id + '/start', { run, ...protocol })
  const job = await request()
  assert.equal((await request()).task.version, 2)
  await assert.rejects(d('/' + w.id + '/start', { run: random(), ...protocol }))
  assert.ok(job.task.owner === 'codex' && job.wake.sessionFirst === w.id && !job.task.handoff)
  const current = await f.call('admin', path(a))
  assert.deepEqual(
    current.events.map(e => [e.kind, e.by]),
    [
      ['claim', 'codex'],
      ['create', 'dot'],
    ],
  )
  assert.equal(current.task.continuationGrant.remaining, 3)
  assert.equal(current.task.reviewPlan.to, 'dot-review')
  assert.equal((await f.call('admin', path(a) + '/wakes')).grant, null)
  const root = rootFor(t)
  const fail = await invoke(job, root, undefined, async () => true, { spawn: () => assert.fail() })
  assert.ok(!fail.ok && fail.notStarted && /绑定/.test(fail.result))
  await d('/' + w.id + '/finish', { run, ...fail })
  const blocked = (await f.call('codex', path(a))).task
  assert.equal(blocked.wakeReceipt.status, 'blocked')
  assert.equal(blocked.stage, 'blocked')
})

test('cancellation, concurrent manual claim, scope edits and revocation invalidate directed startup', async t => {
  const f = await setup(t),
    d = device(f)
  for (const action of ['cancel', 'claim', 'edit', 'revoke']) {
    const a = await create(f, { executionPlan: { mode: 'interactive', verification: '人工检查' } })
    const { wake: w } = await directed(f, a)
    if (action === 'cancel') await f.call('admin', '/wakes/' + w.id + '/cancel', {})
    if (action === 'claim') await claim(f, a)
    if (action === 'edit') await change(f, 'admin', a, 'edit', { goal: '另一个目标' })
    if (action === 'revoke') await f.call('codex', '/wake-unpair', {})
    await assert.rejects(d('/' + w.id + '/start', { ...protocol, run: random() }))
    assert.equal((await f.call('admin', path(a) + '/wakes')).grant, null)
    assert.equal((await f.call('admin', path(a))).task.stage, action === 'claim' ? 'active' : 'ready')
  }
})

test('live caller metadata can register busy but cannot resume busy or cross task/session boundaries', async t => {
  const root = rootFor(t),
    dir = join(root, 'project'),
    id = randomUUID()
  mkdirSync(dir)
  for (const target of ['codex', 'agy']) {
    const base = target === 'codex' ? join(root, '.codex') : join(root, '.gemini', 'antigravity-cli')
    mkdirSync(base, { recursive: true })
    if (target === 'codex') {
      mkdirSync(join(base, 'thread-writer-locks'))
      writeFileSync(join(base, 'thread-writer-locks', id + '.lock'), '')
      const db = new DatabaseSync(join(base, 'state_5.sqlite'))
      db.exec('CREATE TABLE threads(id TEXT,cwd TEXT,rollout_path TEXT,archived INTEGER)')
      db.prepare('INSERT INTO threads VALUES(?,?,?,0)').run(id, dir, import.meta.filename)
      db.close()
    } else {
      mkdirSync(join(base, 'conversations'))
      writeFileSync(join(base, 'conversations', id + '.db'), '')
      const db = new DatabaseSync(join(base, 'conversation_summaries.db'))
      db.exec(
        'CREATE TABLE conversation_summaries(conversation_id TEXT,workspace_uris TEXT,status TEXT,not_fully_idle INTEGER,killed INTEGER,has_waiting_steps INTEGER)',
      )
      db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,1,0,0)').run(
        id,
        JSON.stringify([pathToFileURL(dir).href]),
        'CASCADE_RUN_STATUS_RUNNING',
      )
      db.close()
    }
    verifyCaller(target, id, dir, root)
    assert.throws(() => verifyProvider(target, id, dir, root), /写锁|正忙/)
    assert.throws(() => verifyCaller(target, id, root, root), /目录/)
    assert.throws(() => verifyCaller(target, randomUUID(), dir, root))
  }
})

test('take registers only verified original for this worktree; receiver pulls only round at start; stale and legacy blocked', async t => {
  const f = await setup(t),
    d = device(f)
  await policy(f)
  const a = await create(f),
    root = rootFor(t),
    dir = join(root, 'work'),
    id = randomUUID()
  mkdirSync(dir)
  mkdirSync(join(root, 'bindings'))
  writeFileSync(
    join(root, 'bindings', a.id + '.json'),
    JSON.stringify({ task: a.id, dir, target: 'codex', expires: Date.now() + 300000 }),
  )
  const options = {
    root,
    cwd: dir,
    caller: () => id,
    verify: (actor, value, cwd) => assert.deepEqual([actor, value, cwd], ['codex', id, dir]),
    call: d,
  }
  const take = () =>
    command(f, 'codex', ['take', a.id], { register: t => registerCurrent('codex', t, options) })
  const started = await take()
  assert.ok(started.session.bound && started.session.automatic)
  assert.ok((await take()).session.bound)
  assert.equal(records(root).length, 1)
  assert.ok(!JSON.stringify(started).includes(id))
  const current = (await f.call('admin', path(a))).task
  assert.equal(
    (await registerCurrent('codex', current, { ...options, caller: () => undefined })).bound,
    false,
  )
  assert.equal(
    (await registerCurrent('codex', current, { ...options, caller: () => randomUUID(), verify: () => {} }))
      .bound,
    false,
  )
  assert.equal((await registerCurrent('codex', current, { ...options, cwd: root })).bound, false)
  const result = await revise(f, await submit(f, current))
  assert.equal((await d('/next-v2', { reviewProtocol: 1 })).next, null)
  const n = (await d('/next-v2', protocol)).next
  assert.ok(n)
  const run = random(),
    job = await d('/' + n + '/start', { run, ...protocol })
  assert.equal((await d('/next-v2', { reviewProtocol: 1 })).next, null)
  assert.ok(!JSON.stringify(job).includes('per-round only') && !job.task.goal)
  assert.equal(continuationContext(job.task), records(root)[0].contextHash)
  assert.ok(promptFor(job, null, 'relay-111111111111.json').length < 50)
  const material = (revision, key = run) => d('/' + n + '/material', { run: key, knownRevision: revision })
  await assert.rejects(material(1, random()))
  const known = await material(result.workflow.specRevision)
  assert.deepEqual(known, { decision: await f.call('codex', path(a) + '/feedback') })
  assert.equal((await material(99)).instructions.goal, a.goal)
  assert.equal((await material()).instructions.constraints, a.constraints)
  await d('/' + n + '/finish', { run, ok: true, result: '核对通过' })
  await assert.rejects(material(1))
  assert.equal((await d('/next-v2', protocol)).next, null)
})

const notices = async f => {
  const { receiverKey: key } = await f.call('admin', '/notice-pair', {})
  const call = (path, body) => f.call(key, '/notice-device/' + path, body)
  return { key, call, next: async (run = random()) => (await call('next', { run })).notice }
}
const follow = (f, t, enabled = true) => f.call('admin', path(t) + '/follow', { enabled })
test('notifications are private watched independent outcomes only, bound to device and version, with one concurrent reservation', async t => {
  const f = await setup(t)
  await assert.rejects(f.call('codex', '/notice-pair', {}), e => e.status === 403)
  const n = await notices(f)
  await assert.rejects(f.call('admin', '/notice-pair', {}), e => e.status === 409)
  await assert.rejects(f.call(n.key, '/tasks'), e => e.status === 401)
  await assert.rejects(f.call(n.key, '/wake-device/next'), e => e.status === 401)
  await assert.rejects(f.call('agy-device', '/notice-device/next', { run: random() }), e => e.status === 401)
  const untracked = await claim(f, await create(f))
  await approve(f, await submit(f, untracked))
  const a = await claim(f, await create(f))
  await follow(f, a)
  const s = await submit(f, a)
  assert.equal(await n.next(), null)
  const approved = await approve(f, s)
  const firstRun = random(),
    secondRun = random()
  const [one, two] = await Promise.all([n.next(firstRun), n.next(secondRun)])
  const run = one ? firstRun : secondRun
  const notice = one ?? two
  assert.equal([one, two].filter(Boolean).length, 1)
  assert.deepEqual(notice, {
    id: notice.id,
    taskId: a.id,
    round: 1,
    version: approved.version,
    state: 'release',
  })
  assert.equal(toastData(notice).link, 'https://relay.example.invalid/#task-' + a.id)
  assert.throws(() => toastData({ ...notice, state: '<fake>' }))
  assert.throws(() => toastData(notice, 'https://evil.invalid'))
  assert.equal(await n.next(), null)
  await assert.rejects(
    n.call('finish', { run: random(), id: notice.id, status: 'delivered' }),
    e => e.status === 409,
  )
  assert.deepEqual(await n.next(run), notice)
  for (let i = 0; i < 2; i++) await n.call('finish', { run, id: notice.id, status: 'delivered' })
  assert.equal(await n.next(run), null)
  const after = (await f.call('admin', path(a))).task
  assert.deepEqual(after, approved)
  assert.equal(after.stage, 'done')
  const privateOnOther = await f.active('outside', {
    to: '',
    workflow: undefined,
    reviewMode: 'public',
    reviewer: '',
    reviewLevel: 'routine',
  })
  await assert.rejects(f.call('admin', path(privateOnOther) + '/follow', { enabled: true }))
  await f.call('admin', '/notice-unpair', {})
  await assert.rejects(n.next(), e => e.status === 401)
})

test('experience, actual human feedback and release gates remain distinct; obsolete and public nodes never toast', async t => {
  const f = await setup(t),
    n = await notices(f)
  const x = await claim(
    f,
    await create(f, { workflow: { structured: true, experience: { method: 'preview', to: 'admin' } } }),
  )
  const ready = await approve(f, await submit(f, x))
  assert.equal(ready.stage, 'review')
  const run = random()
  const notice = await n.next(run)
  assert.equal(notice.state, 'preview')
  await n.call('finish', { id: notice.id, run, status: 'delivered' })
  await assert.rejects(
    change(f, 'admin', ready, 'experienceapprove', {
      note: '未体验',
      findings: [],
      artifactHash: evidence.artifactHash,
    }),
  )
  const result = await change(f, 'admin', ready, 'experienceapprove', {
    note: '实际体验通过',
    experienced: true,
    findings: [],
    artifactHash: evidence.artifactHash,
  })
  const last = await n.next()
  assert.deepEqual(
    [last.state, last.taskId, last.round, last.version],
    ['release', result.id, 1, result.version],
  )
  assert.equal(await n.next(), null)
  for (const op of ['unfollow', 'reopen', 'public', 'revise']) {
    let a = await claim(f, await create(f))
    await follow(f, a)
    if (op === 'public') a = await change(f, 'admin', a, 'visibility', { visibility: 'public' })
    const s = await submit(f, a)
    if (op === 'revise') await revise(f, s)
    else {
      const approved = await approve(f, s)
      if (op === 'unfollow') await follow(f, a, false)
      if (op === 'reopen') await change(f, 'admin', approved, 'reopen', { note: '新的真实反馈' })
    }
    assert.equal(await n.next(), null, op)
  }
})
test('disabled Windows notice, saved receipt and lost acknowledgement: no duplicate, scoped fallback to Dot', async t => {
  const f = await setup(t),
    n = await notices(f)
  const a = await claim(f, await create(f))
  await follow(f, a)
  await approve(f, await submit(f, a))
  let saved = null,
    attempts = 0,
    loss = true
  const channel = {
    call: async (p, b) => {
      const response = await n.call(p, b)
      if (p === 'finish' && loss) {
        loss = false
        throw Error('offline')
      }
      return response
    },
    show: async () => {
      attempts++
      return 'disabled_user'
    },
    load: () => saved,
    save: v => (saved = structuredClone(v)),
    clear: () => (saved = null),
    report: () => {},
  }
  await assert.rejects(deliverNotice(channel), /offline/)
  assert.equal(saved.status, 'disabled_user')
  assert.equal(await deliverNotice(channel), true)
  assert.equal(await deliverNotice(channel), false)
  assert.equal(attempts, 1)
  for (const actor of ['admin', 'dot']) {
    const fallback = (await f.call(actor, '/patrol')).notices
    assert.deepEqual(
      fallback.map(n => [n.taskId, n.reason]),
      [[a.id, 'disabled_user']],
    )
    assert.ok(!JSON.stringify(fallback).includes('evidence-only'))
  }
  for (const actor of ['outside', 'dot-review', 'codex', 'agy'])
    assert.equal((await f.call(actor, '/patrol')).notices, undefined)
  await follow(f, a, false)
  assert.equal((await f.call('dot', '/patrol')).notices, undefined)
})

test('unconfirmed, failed and interrupted notices keep distinct fallback reasons without another display', async t => {
  const f = await setup(t)
  const n = await notices(f)
  for (const reason of ['unconfirmed', 'windows_error', 'interrupted']) {
    const task = await claim(f, await create(f))
    await follow(f, task)
    const approved = await approve(f, await submit(f, task))
    let saved = null,
      displays = 0
    const reported = []
    if (reason === 'interrupted') {
      const run = random()
      const notice = await n.next(run)
      saved = { id: notice.id, taskId: task.id, run, status: 'interrupted' }
    }
    const channel = {
      call: n.call,
      load: () => saved,
      save: r => (saved = structuredClone(r)),
      clear: () => (saved = null),
      show: async () => {
        displays++
        if (reason === 'windows_error') throw Error('simulated Windows failure')
        return 'unconfirmed'
      },
      report: r => reported.push(r),
    }
    assert.equal(await deliverNotice(channel), true)
    assert.equal(await deliverNotice(channel), false)
    assert.equal(displays, reason === 'interrupted' ? 0 : 1)
    assert.deepEqual(reported, [{ online: true, job: task.id, state: reason }])
    const item = (await f.call('dot', '/patrol')).notices.find(r => r.taskId === task.id)
    assert.equal(item.reason, reason)
    assert.equal(item.version, approved.version)
    assert.deepEqual((await f.call('admin', path(task))).task, approved)
  }
})

test('after technical pass the user can return detailed feedback to the same executor, without granting work or publishing', async t => {
  const f = await setup(t),
    n = await notices(f)
  const a = await claim(f, await create(f))
  await follow(f, a)
  const done = await approve(f, await submit(f, a))
  const note = '原执行人核对\n' + '新的反馈与具体复现'.repeat(45)
  await assert.rejects(change(f, 'admin', done, 'reopen', { note, to: 'agy' }))
  await assert.rejects(change(f, 'codex', done, 'reopen', { note, to: 'codex' }))
  const reopened = await change(f, 'admin', done, 'reopen', { note, to: 'codex' })
  assert.equal(reopened.target, 'codex')
  assert.equal(reopened.owner, null)
  assert.equal(reopened.continuationGrant, undefined)
  assert.equal(reopened.visibility, 'private')
  assert.equal(await n.next(), null)
  await assert.rejects(f.call('codex', path(a) + '/feedback'), e => e.code === 'no_decision')
  await assert.rejects(change(f, 'agy', reopened, 'claim'))
  const accepted = await command(f, 'codex', ['take', a.id])
  assert.equal(accepted.task.note, note)
  const review = await submit(f, (await f.call('codex', path(a))).task)
  assert.deepEqual(
    [review.stage, review.review.round, review.review.to, review.review.decision],
    ['review', 2, 'dot-review', null],
  )
  assert.equal(await n.next(), null)
})

test('changed spec invalidates a queued run, rejects old registrations and sends new requirements only after explicit reauthorization', async t => {
  const f = await setup(t),
    d = device(f)
  await policy(f)
  const a = await claim(f, await create(f))
  const bind = (task, epoch) =>
    d('/session', {
      taskId: a.id,
      sender: 'admin',
      purpose: 'takeover',
      sessionMode: 'bound',
      enabled: true,
      currentVersion: task.version,
      epoch,
    })
  const epoch = random()
  await bind(a, epoch)
  await assert.rejects(bind(a, random()), e => e.code === 'session_exists')
  const back = await revise(f, await submit(f, a))
  const before = await d('/next-v2', protocol)
  const changed = await change(f, 'admin', back, 'edit', { constraints: '新约束' })
  assert.equal(changed.continuationGrant, undefined)
  assert.equal(changed.workflow.specRevision, a.workflow.specRevision + 1)
  await assert.rejects(bind(a, random()), e => e.code === 'stale')
  await assert.rejects(d('/' + before.next + '/start', { ...protocol, run: random() }))
  assert.equal((await d('/next-v2', protocol)).next, null)
  const granted = await change(f, 'admin', changed, 'continuationauthorize', {
    enabled: true,
    owner: 'codex',
    maxRuns: 1,
  })
  await bind(granted, random())
  const { next } = await d('/next-v2', protocol)
  const run = random()
  await d('/' + next + '/start', { ...protocol, run })
  const info = await d('/' + next + '/material', { run, knownRevision: a.workflow.specRevision })
  assert.equal(info.instructions.constraints, '新约束')
  assert.equal(info.decision.feedback, back.review.feedback)
})

test('restart cleans only the matching interrupted material before receipt replay and never transmits local metadata', async t => {
  const dir = rootFor(t),
    name = 'relay-abcd00001234.json',
    path = join(dir, name)
  const text = '材料',
    cleanup = {
      dir,
      name,
      size: Buffer.byteLength(text),
      digest: createHash('sha256').update(text).digest('hex'),
    }
  writeFileSync(path, text)
  let saved = { id: 9, run: random(), ok: false, result: 'interrupted', cleanup }
  const d = new Delivery({
    actor: 'agy',
    clearMaterial,
    read: () => saved,
    report: () => {},
    clear: () => (saved = null),
    call: async (p, body) => {
      assert.equal(p, '/9/finish')
      assert.ok(!existsSync(path))
      assert.deepEqual(Object.keys(body).sort(), ['ok', 'result', 'run'])
      return { state: 'failed' }
    },
  })
  await d.flush()
  assert.equal(saved, null)
  writeFileSync(path, '他人')
  assert.throws(() => clearMaterial(cleanup))
  assert.ok(existsSync(path))
  assert.throws(() => clearMaterial({ ...cleanup, name: '../unrelated.json' }))
})
