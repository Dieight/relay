import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, realpathSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { fixture, ask, handoff, random } from './wake-fixture.mjs'
import { prepareSession, stageBinding, records } from '../client/wake-sessions.mjs'
import { Delivery } from '../client/wake-receiver.mjs'
import { run } from '../public/relay.mjs'
import { argumentsFor, reportFor } from '../client/wake-model.mjs'
const setup = async t => {
  const f = await fixture()
  t.after(() => f.mf.dispose())
  return f
}
const route = (task, op = 'wakes') => '/tasks/' + task.id + '/' + op
const purpose = 'ask'
const bound = (task, epoch, sender = 'codex') => ({
  taskId: task.id,
  sender,
  purpose,
  sessionMode: 'bound',
  epoch,
  enabled: true,
})
const reset = (task, mode = 'bound', to = 'agy', p = 'ask') => ({
  version: task.version,
  to,
  purpose: p,
  sessionMode: mode,
})
const req = (task, mode = 'persistent', to = 'agy', more = {}) => ({
  ...ask(task, to),
  sessionMode: mode,
  ...more,
})
const start = (call, w, runId = random(), target = 'agy') =>
  call(target + '-device', '/wake-device/' + w.id + '/start', { run: runId, sessionProtocol: 1 })
const finish = (call, w, runId, target = 'agy') =>
  call(target + '-device', '/wake-device/' + w.id + '/finish', {
    run: runId,
    ok: true,
    result: 'local synthetic',
  })
const reject = (p, code) => assert.rejects(p, e => e.code === code)
test('persistent session epoch is exact per task sender target purpose, starts only once and old receivers fail closed', async t => {
  const { active, call } = await setup(t),
    task = await active()
  const first = (await call('codex', route(task), req(task))).wake
  assert.equal(first.sessionFirst, first.id)
  const old = await call('agy-device', '/wake-device/' + first.id + '/start', { run: random() })
  assert.equal(old.wake.state, 'failed')
  assert.equal(old.task, null)
  await reject(call('agy-device', '/wake-device/' + first.id + '/start', { run: random() }), 'not_queued')
  await call('codex', route(task, 'wake-session-reset'), {
    ...reset(task, 'persistent'),
    generation: first.sessionEpoch,
  })
  const next = (await call('codex', route(task), req(task))).wake
  assert.notEqual(next.sessionEpoch, first.sessionEpoch)
  const runId = random()
  await start(call, next, runId)
  await finish(call, next, runId)
  const again = (await call('codex', route(task), req(task))).wake
  assert.equal(again.sessionEpoch, next.sessionEpoch)
  assert.equal(again.sessionFirst, next.id)
  await call('codex', route(task, 'wake-session-reset'), {
    ...reset(task, 'persistent'),
    generation: again.sessionEpoch,
  })
  assert.equal((await call('codex', '/wakes/' + again.id)).wake.state, 'cancelled')
  const admin = (await call('admin', route(task), req(task))).wake
  assert.notEqual(admin.sessionEpoch, again.sessionEpoch)
  assert.equal((await call('codex', route(task))).targets[0].sessions, undefined)
  assert.equal(
    (await call('admin', route(task))).targets.find(x => x.id === 'agy').sessions[0].mode,
    'persistent',
  )
})
test('only local receiver binds an opaque epoch, sender cannot inject IDs, unbind and rebind cancel old work', async t => {
  const { active, call } = await setup(t),
    task = await active(),
    epoch = random()
  await reject(call('codex', route(task), req(task, 'bound')), 'session_unbound')
  await reject(
    call('codex', route(task), req(task, 'temporary', 'agy', { sessionId: randomUUID() })),
    'invalid',
  )
  await reject(call('codex', '/wake-device/session', bound(task, epoch)), 'unauthorized')
  await call('agy-device', '/wake-device/session', bound(task, epoch))
  assert.equal((await call('agy-device', '/wake-device/session/' + task.id)).sessions[0].epoch, epoch)
  assert.equal((await call('codex', route(task))).targets[0].sessions[0].mode, 'bound')
  assert.equal(
    (await call('admin', route(task))).targets.find(x => x.id === 'agy').sessions[0].sender,
    'codex',
  )
  await reject(call('admin', route(task), req(task, 'bound')), 'session_unbound')
  const w = (await call('codex', route(task), req(task, 'bound'))).wake
  assert.equal(w.sessionEpoch, epoch)
  const runId = random()
  await start(call, w, runId)
  const replacement = random()
  assert.equal((await call('agy-device', '/wake-device/session', bound(task, epoch))).replayed, true)
  await call('agy-device', '/wake-device/session', bound(task, replacement))
  await reject(call('agy-device', '/wake-device/session', bound(task, epoch)), 'stale')
  await reject(
    call('codex', route(task, 'wake-session-reset'), { ...reset(task), generation: epoch }),
    'stale',
  )
  await reject(call('agy-device', '/wake-device/session', { ...bound(task, epoch), enabled: false }), 'stale')
  assert.equal((await call('codex', '/wakes/' + w.id)).wake.state, 'cancelled')
  assert.equal((await call('agy-device', '/wake-device/next')).running, null)
  await reject(finish(call, w, runId), 'stale_run')
  const w2 = (await call('codex', route(task), req(task, 'bound'))).wake
  assert.equal(w2.sessionEpoch, replacement)
  await call('codex', route(task, 'wake-session-reset'), { ...reset(task), generation: w2.sessionEpoch })
  assert.equal((await call('codex', '/wakes/' + w2.id)).wake.state, 'cancelled')
  await reject(call('codex', route(task), req(task, 'bound')), 'session_unbound')
  await reject(call('agy-device', '/tasks'), 'unauthorized')
})
test('question binding never grants execution, visibility/rotation remove authorization, failed bound handoff is atomic', async t => {
  const { active, call, pair } = await setup(t),
    task = await active()
  await call('agy-device', '/wake-device/session', bound(task, random()))
  await reject(
    call('codex', route(task), req(task, 'bound', 'agy', { mode: 'takeover' })),
    'handoff_required',
  )
  await call('admin', route(task, 'wake-authorization'), { version: task.version, to: 'agy', enabled: true })
  await reject(
    call('codex', route(task, 'handoff-wake'), { ...handoff(task), sessionMode: 'bound' }),
    'session_unbound',
  )
  assert.deepEqual((await call('codex', '/tasks/' + task.id)).task, task)
  const pub = (
    await call('codex', route(task, 'visibility'), { version: task.version, visibility: 'public' })
  ).task
  await reject(call('agy-device', '/wake-device/session', bound(pub, random())), 'wake_forbidden')
  const priv = (
    await call('codex', route(pub, 'visibility'), { version: pub.version, visibility: 'private' })
  ).task
  await reject(call('codex', route(priv), req(priv, 'bound')), 'session_unbound')
  await call('agy-device', '/wake-device/session', bound(priv, random()))
  await pair('agy', true)
  await reject(call('codex', route(priv), req(priv, 'bound')), 'session_unbound')
})
test('new final confirmation prevents local preparation race from launching model', async t => {
  const { active, call } = await setup(t),
    task = await active()
  const w = (await call('codex', route(task), req(task))).wake
  let pending = null,
    launches = 0
  const receiver = new Delivery({
    actor: 'agy',
    call: (p, b) => call('agy-device', '/wake-device' + p, b),
    read: () => pending,
    write: r => (pending = r),
    clear: () => (pending = null),
    report: () => {},
    invoke: async (_job, signal, confirm) => {
      await call('codex', route(task, 'wake-session-reset'), {
        ...reset(task, 'persistent'),
        generation: w.sessionEpoch,
      })
      if ((await confirm()) && !signal.aborted) launches++
      return { ok: false, result: 'cancelled' }
    },
  })
  await receiver.signal()
  assert.equal(launches, 0)
  assert.equal(pending, null)
  assert.equal((await call('codex', '/wakes/' + w.id)).wake.state, 'cancelled')
})
test('CLI chooses all modes and reset without exposing provider UUID', async t => {
  const f = await setup(t),
    task = await f.active()
  const cli = async args => {
    let output
    await run([...args, '--json'], () => 'codex', 'test', {
      send: f.call,
      write: x => (output = JSON.parse(x)),
      input: Readable.from([]),
    })
    return output
  }
  const epoch = random()
  await f.call('agy-device', '/wake-device/session', bound(task, epoch))
  const w = (await cli(['wake', String(task.id), '--to', 'agy', '--text', 'synthetic', '--session', 'bound']))
    .wake
  assert.equal(w.sessionMode, 'bound')
  assert.equal(w.sessionEpoch, epoch)
  await cli(['wake-session-reset', String(task.id), '--to', 'agy', '--purpose', 'ask', '--session', 'bound'])
  await assert.rejects(
    cli(['wake', String(task.id), '--to', 'agy', '--text', 'synthetic', '--session', 'bound']),
  )
  await assert.rejects(
    cli([
      'handoff',
      String(task.id),
      '--version',
      String(task.version),
      '--to',
      'agy',
      '--session',
      'persistent',
    ]),
  )
})
test('local state persists exact session after reconstruction, rejects missing or different scope and failure', t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'relay-session-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'work')
  mkdirSync(cwd)
  const uuid = randomUUID(),
    epoch = random()
  const make = (id, more = {}) => ({
    wake: {
      id,
      taskId: 1,
      sender: 'codex',
      target: 'agy',
      mode: 'ask',
      sessionMode: 'persistent',
      sessionEpoch: epoch,
      sessionFirst: 1,
      ...more,
    },
    task: { id: 1 },
  })
  const verify = (target, id, dir) => {
    assert.equal(target, 'agy')
    assert.equal(id, uuid)
    assert.equal(dir, cwd)
  }
  let a = prepareSession(root, make(1), () => cwd, { verify })
  assert.equal(a.id, null)
  assert.throws(() => prepareSession(root, make(1), () => cwd, { verify }), /正在运行/)
  a.capture(uuid)
  a.complete(true)
  a.done()
  a = prepareSession(root, make(2), () => cwd, { verify })
  assert.equal(a.id, uuid)
  assert.throws(() => a.capture(randomUUID()), /不符/)
  a.done()
  assert.throws(() => prepareSession(root, make(2, { sender: 'admin' }), () => cwd, { verify }), /不匹配/)
  assert.throws(
    () => prepareSession(root, make(2, { sessionEpoch: random() }), () => cwd, { verify }),
    /不存在/,
  )
  assert.throws(() => prepareSession(root, make(2, { mode: 'takeover' }), () => cwd, { verify }), /不匹配/)
  const interrupted = make(3, { sessionEpoch: random(), sessionFirst: 3 })
  a = prepareSession(root, interrupted, () => cwd, { verify })
  a.done()
  assert.throws(() => prepareSession(root, interrupted, () => cwd, { verify }), /未完成初始化/)
})
test('local bound registry must match exact scope and mode, provider IDs never routed by request text or receipts', t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'relay-session-bind-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'project')
  mkdirSync(cwd)
  const id = randomUUID(),
    verify = () => {}
  const epoch = stageBinding(
    root,
    { task: 1, target: 'codex', sender: 'agy', purpose: 'ask', id, dir: cwd },
    verify,
  )
  const job = {
    wake: {
      id: 1,
      taskId: 1,
      sender: 'agy',
      target: 'codex',
      mode: 'ask',
      sessionMode: 'bound',
      sessionEpoch: epoch,
      text: 'use arbitrary ' + randomUUID(),
    },
    task: { id: 1 },
  }
  const plan = prepareSession(
    root,
    job,
    () => {
      throw Error('wrong directory')
    },
    { verify },
  )
  assert.equal(plan.id, id)
  const args = argumentsFor('codex', false, plan)
  assert.equal(args.at(-2), id)
  assert.equal(args.includes('--ephemeral'), false)
  assert.ok(args.includes('read-only'))
  assert.ok(!args.includes('--last'))
  assert.equal(reportFor('Session ' + id).result.includes(id), false)
  plan.done()
  assert.throws(
    () =>
      stageBinding(root, { task: 2, target: 'codex', sender: 'agy', purpose: 'ask', id, dir: cwd }, verify),
    /其他工单/,
  )
  assert.throws(
    () =>
      prepareSession(root, { ...job, wake: { ...job.wake, sessionEpoch: random() } }, () => cwd, { verify }),
    /不存在/,
  )
  assert.equal(records(root).length, 1)
})
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../server/store.ts'
import { admin } from '../shared/model.ts'
test('bound lease expires, cannot be revived by stale device retry or claimed using old epoch', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const store = new Store((sql, ...args) => db.prepare(sql).all(...args))
    let now = 100000000
    const call = (a, path, body) =>
      store.run(
        {
          path,
          method: body ? 'POST' : 'GET',
          body: body ?? {},
          key: '',
          params: new URLSearchParams(),
          fingerprint: JSON.stringify([path, body]),
          issuedHash: 'h' + now,
        },
        a,
        now++,
      )
    const c = call(admin, '/agents', { id: 'codex', name: 'codex' }).agent
    const a = call(admin, '/agents', { id: 'agy', name: 'agy' }).agent
    store.wake.pair(a, 'd', now++, false)
    const { task: t } = call(c, '/tasks', {
      title: 'lease test',
      goal: 'g',
      constraints: 'c',
      acceptance: 'a',
      reviewMode: 'public',
      reviewLevel: 'routine',
    })
    const { task } = call(c, '/tasks/' + t.id + '/claim', { version: t.version })
    const epoch = random()
    store.wake.deliver('/wake-device/session', 'POST', bound(task, epoch), a, now++)
    assert.equal(call(c, route(task)).targets[0].sessions[0].generation, epoch)
    now += 24 * 60 * 60 * 1000 + 1
    assert.equal(call(c, route(task)).targets[0].sessions, undefined)
    assert.throws(() => call(c, route(task), req(task, 'bound')), /未绑定/)
    assert.throws(
      () => store.wake.deliver('/wake-device/session', 'POST', bound(task, epoch), a, now++),
      /撤销或替换/,
    )
    const replacement = random()
    store.wake.deliver('/wake-device/session', 'POST', bound(task, replacement), a, now++)
    assert.equal(call(c, route(task)).targets[0].sessions[0].generation, replacement)
  } finally {
    db.close()
  }
})
test('new CLI never silently asks an old service to run a substitute temporary session', async () => {
  const calls = []
  await assert.rejects(
    run(
      ['wake', '1', '--to', 'agy', '--text', 'synthetic', '--session', 'persistent'],
      () => 'test',
      'relay-test',
      {
        send: async (_token, path, body) => {
          calls.push({ path, body })
          return { wakes: [], targets: [{ id: 'agy', paired: true, online: true }] }
        },
        write: () => {},
      },
    ),
    /服务端不支持/,
  )
  assert.deepEqual(calls, [{ path: '/tasks/1/wakes', body: undefined }])
})
