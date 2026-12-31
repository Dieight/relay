import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { Store } from '../server/store.ts'
import { admin } from '../shared/model.ts'
import { fixture, ask, handoff, random } from './wake-fixture.mjs'
import {
  selectDirectory,
  records,
  stageBinding,
  registerBinding,
  verifyProvider,
} from '../client/wake-sessions.mjs'
import { argumentsFor, invoke } from '../client/wake-model.mjs'
import { Delivery, deviceApi } from '../client/wake-receiver.mjs'
import { sessionCommand } from '../client/wake.mjs'
import { run } from '../public/relay.mjs'

const localRoot = (t, base = tmpdir()) => {
  mkdirSync(base, { recursive: true })
  const temp = realpathSync(base),
    root = mkdtempSync(join(temp, 'relay-review-16-'))
  t.after(() => {
    const rel = relative(temp, realpathSync(root))
    assert.ok(rel.startsWith('relay-review-16-') && !isAbsolute(rel) && !rel.includes('..'))
    rmSync(root, { recursive: true, force: true })
  })
  return root
}
// The release coordinator deliberately checks out candidates under
// LOCALAPPDATA, which is an unauthorized project directory. Keep the two
// positive directory tests in an independent, explicitly test-only project
// parent outside that protected tree. Never relax selectDirectory for tests.
const projectFixtureBase = () =>
  process.platform === 'win32'
    ? join(process.env.USERPROFILE, 'relay-session-review-fixtures')
    : join(process.cwd(), 'var', 'review-fixtures')
const relay = async t => {
  const f = await fixture()
  t.after(() => f.mf.dispose())
  return f
}
const path = task => '/tasks/' + task.id
const request = task => ({ ...ask(task), sessionMode: 'persistent' })
const job = (epoch = random(), id = 1, mode = 'persistent', target = 'agy') => ({
  wake: {
    id,
    taskId: 1,
    sender: target === 'agy' ? 'codex' : 'agy',
    target,
    mode: 'ask',
    sessionMode: mode,
    sessionEpoch: epoch,
    sessionFirst: 1,
    text: 'synthetic only',
  },
  task: {
    id: 1,
    title: 'Synthetic review regression',
    goal: 'Read only',
    constraints: 'No tools',
    acceptance: 'Short answer',
  },
})
const error = (status, code, uncertain = false) =>
  Object.assign(Error('synthetic rejected'), { status, code, uncertain })
test('Windows folder boundary rejects configured project parent and drive root, accepts one project only', t => {
  const root = localRoot(t, projectFixtureBase())
  if (process.platform !== 'win32') return t.skip('Windows folder semantics')
  const parent = join(root, 'projects')
  mkdirSync(parent, { recursive: true })
  const before = process.env.RELAY_PROJECTS_ROOT
  process.env.RELAY_PROJECTS_ROOT = parent
  t.after(() => {
    if (before === undefined) delete process.env.RELAY_PROJECTS_ROOT
    else process.env.RELAY_PROJECTS_ROOT = before
  })
  assert.throws(() => selectDirectory(root, parent), /单个授权项目/)
  assert.throws(() => selectDirectory(root, 'C:\\'), /单个授权项目/)
  if (process.env.USERPROFILE)
    assert.throws(() => selectDirectory(root, process.env.USERPROFILE), /单个授权项目/)
  const cwd = join(root, 'isolated-project')
  mkdirSync(cwd)
  assert.equal(selectDirectory(root, cwd), cwd)
})
test('AGY exact current tool permission families deny edit_file for ask and swarm in both modes', () => {
  for (const work of [false, true]) {
    const args = argumentsFor('agy', work)
    const deny = JSON.parse(args[args.indexOf('--settings') + 1]).permissions.deny
    assert.ok(deny.includes('swarm(*)'))
    assert.ok(deny.includes('command(*)') && deny.includes('mcp(*)'))
    assert.equal(deny.includes('edit_file(*)'), !work)
    assert.equal(deny.includes('write_file(*)'), !work)
    assert.ok(args.includes('--no-server'))
  }
})
test('first queued persistent cancellation retires only its unused epoch and next wake starts cleanly', async t => {
  const { active, call } = await relay(t),
    task = await active()
  const first = (await call('codex', path(task) + '/wakes', request(task))).wake
  await call('codex', '/wakes/' + first.id + '/cancel', {})
  assert.equal((await call('codex', path(task) + '/wakes')).targets[0].sessions, undefined)
  const second = (await call('codex', path(task) + '/wakes', request(task))).wake
  assert.notEqual(second.sessionEpoch, first.sessionEpoch)
  assert.equal(second.sessionFirst, second.id)
  assert.equal((await call('codex', '/wakes/' + first.id)).wake.state, 'cancelled')
  const runId = random()
  await call('agy-device', '/wake-device/' + second.id + '/start', { run: runId, sessionProtocol: 1 })
  await call('agy-device', '/wake-device/' + second.id + '/finish', {
    run: runId,
    ok: true,
    result: 'initialized',
  })
  const third = (await call('codex', path(task) + '/wakes', request(task))).wake
  await call('codex', '/wakes/' + third.id + '/cancel', {})
  const fourth = (await call('codex', path(task) + '/wakes', request(task))).wake
  assert.equal(
    fourth.sessionEpoch,
    second.sessionEpoch,
    'an initialized route survives later queued cancellations',
  )
  assert.equal(fourth.sessionFirst, second.id)
})
function timedStore(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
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
  const created = call(c, '/tasks', {
    title: 'test',
    goal: 'g',
    constraints: 'c',
    acceptance: 'a',
    reviewLevel: 'routine',
    reviewMode: 'public',
  }).task
  const task = call(c, path(created) + '/claim', { version: created.version }).task
  return {
    call,
    c,
    a,
    task,
    device: (p, b) =>
      store.wake.deliver('/wake-device' + p, b === undefined ? 'GET' : 'POST', b ?? {}, a, now++),
    advance: ms => (now += ms),
  }
}
for (const state of ['queued', 'waiting']) {
  test('first ' + state + ' persistent request expiry retires generation, no manual reset required', t => {
    const f = timedStore(t),
      { call, c, task, advance } = f
    let current = task,
      body = request(task)
    if (state === 'waiting') {
      current = call(c, path(task) + '/handoff', handoff(task)).task
      body = { ...request(current), mode: 'takeover' }
    }
    const first = call(c, path(current) + '/wakes', body).wake
    assert.equal(first.state, state)
    advance(16 * 60000)
    assert.equal(call(c, '/wakes/' + first.id).wake.state, 'expired')
    const next = call(c, path(current) + '/wakes', body).wake
    assert.equal(next.sessionFirst, next.id)
    assert.notEqual(next.sessionEpoch, first.sessionEpoch)
  })
}
test('confirmed never-started receipt retires first route; late receipt cannot touch a newer replacement', t => {
  const { call, c, task, device, advance } = timedStore(t),
    route = path(task) + '/wakes'
  const first = call(c, route, request(task)).wake,
    run1 = random()
  device('/' + first.id + '/start', { run: run1, sessionProtocol: 1 })
  advance(6 * 60000)
  // Expiry preserves uncertain running history until the corresponding device
  // explicitly proves it never launched.
  const successor = call(c, route, request(task)).wake
  assert.equal(successor.sessionEpoch, first.sessionEpoch)
  const late = device('/' + first.id + '/finish', {
    run: run1,
    ok: false,
    notStarted: true,
    result: 'not launched',
  })
  assert.equal(late.state, 'expired')
  assert.equal(call(c, '/wakes/' + successor.id).wake.state, 'cancelled')
  const replacement = call(c, route, request(task)).wake
  assert.notEqual(replacement.sessionEpoch, first.sessionEpoch)
  device('/' + first.id + '/finish', { run: run1, ok: false, notStarted: true, result: 'retry' })
  assert.equal(call(c, '/wakes/' + replacement.id).wake.state, 'queued')
  assert.equal(call(c, route).targets[0].sessions[0].generation, replacement.sessionEpoch)
})
test('real invoke final confirmation false or thrown leaves no first reservation and never calls provider', async t => {
  const root = localRoot(t)
  const runtime = {
    spawn: () => {
      throw Error('provider must never be called')
    },
  }
  for (const confirm of [
    async () => false,
    async () => {
      throw Error('network lost')
    },
  ]) {
    const j = job()
    const result = await invoke(j, root, new AbortController().signal, confirm, runtime)
    assert.equal(result.ok, false)
    assert.equal(result.notStarted, true)
    assert.equal(records(root).length, 0)
  }
})
test('Delivery forwards definite not-started result with its run and next explicit persistent wake can create', async t => {
  const root = localRoot(t),
    { active, call } = await relay(t),
    task = await active()
  const first = (await call('codex', path(task) + '/wakes', request(task))).wake
  let pending = null
  const receiver = new Delivery({
    actor: 'agy',
    call: (p, b) => call('agy-device', '/wake-device' + p, b),
    read: () => pending,
    write: r => (pending = r),
    clear: () => (pending = null),
    report: () => {},
    invoke: (j, signal) =>
      invoke(j, root, signal, async () => false, { spawn: () => assert.fail('model must not spawn') }),
  })
  await receiver.signal()
  assert.equal(records(root).length, 0)
  assert.equal(pending, null)
  assert.equal((await call('codex', '/wakes/' + first.id)).wake.state, 'failed')
  const next = (await call('codex', path(task) + '/wakes', request(task))).wake
  assert.equal(next.sessionFirst, next.id)
  assert.notEqual(next.sessionEpoch, first.sessionEpoch)
})
function agyFixture(root) {
  const home = join(root, 'fake-home'),
    base = join(home, '.gemini', 'antigravity-cli'),
    folder = join(base, 'conversations')
  mkdirSync(folder, { recursive: true })
  const db = new DatabaseSync(join(base, 'conversation_summaries.db'))
  db.exec(
    'CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,workspace_uris TEXT,status TEXT,not_fully_idle INTEGER,killed INTEGER,has_waiting_steps INTEGER)',
  )
  const put = (id, dir, status = 'CASCADE_RUN_STATUS_IDLE', busy = 0) => {
    db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES(?,?,?,?,0,0)').run(
      id,
      JSON.stringify([pathToFileURL(dir).href]),
      status,
      busy,
    )
    writeFileSync(join(folder, id + '.db'), 'synthetic provider marker')
  }
  return { db, home, put, verify: (target, id, dir) => verifyProvider(target, id, dir, home) }
}
function fakeAgy(id, log) {
  return (exe, args, options) => {
    assert.ok(args.includes('--no-server'))
    assert.ok(!args.includes('--server'))
    log.push({ exe, args: args.slice(), cwd: options.cwd })
    const child = new EventEmitter()
    child.pid = 42
    child.exitCode = null
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.stdin = new Writable({
      write(_c, _e, cb) {
        cb()
      },
    })
    child.stdin.on('finish', () =>
      queueMicrotask(() => {
        child.stdout.write(
          JSON.stringify({ event: 'init', conversation_id: id, init: { cwd: options.cwd } }) + '\n',
        )
        child.stdout.write(
          JSON.stringify({
            event: 'result',
            result: { conversation_id: id, status: 'SUCCESS', response: 'READY' },
          }) + '\n',
        )
        child.stdout.end()
        child.stderr.end()
        child.exitCode = 0
        child.emit('close', 0)
      }),
    )
    return child
  }
}
test('AGY stopped shared service and unrelated active shared conversation do not block --no-server; exact busy UUID does', async t => {
  const root = localRoot(t),
    f = agyFixture(root),
    id = randomUUID(),
    epoch = random(),
    log = []
  // The provider process is mocked even outside Windows. Supply a synthetic
  // app-data root so actual binary path resolution remains exercised without
  // depending on the host having the Windows environment variable.
  const priorAppData = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = join(root, 'appdata-fixture')
  t.after(() => {
    if (priorAppData === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = priorAppData
  })
  try {
    const original = cp.spawnSync
    let sharedStatus = 'Status: stopped\n',
      probes = 0
    cp.spawnSync = (...args) => {
      if (args[1]?.[0] === 'server' && args[1]?.[1] === 'status') {
        probes++
        return { status: 0, stdout: sharedStatus }
      }
      return original(...args)
    }
    syncBuiltinESMExports()
    t.after(() => {
      cp.spawnSync = original
      syncBuiltinESMExports()
    })
    const runtime = { spawn: fakeAgy(id, log), verify: f.verify }
    const first = await invoke(job(epoch), root, new AbortController().signal, async () => true, runtime)
    assert.equal(first.ok, true)
    assert.equal(log[0].exe, join(root, 'appdata-fixture', 'agy', 'bin', 'agy.exe'))
    const cwd = records(root)[0].dir
    f.put(id, cwd)
    sharedStatus = 'Status: running\nActive turns: 1\n'
    const other = join(root, 'other')
    mkdirSync(other)
    f.put(randomUUID(), other, 'CASCADE_RUN_STATUS_RUNNING', 1)
    const second = await invoke(job(epoch, 2), root, new AbortController().signal, async () => true, runtime)
    assert.equal(second.ok, true)
    assert.equal(log[1].args[log[1].args.indexOf('--conversation') + 1], id)
    // External provider begins a selected turn while the final network
    // confirmation is in flight. The synchronous exact recheck must stop spawn.
    const duringConfirm = await invoke(
      job(epoch, 3),
      root,
      new AbortController().signal,
      async () => {
        f.put(id, cwd, 'CASCADE_RUN_STATUS_RUNNING', 1)
        return true
      },
      runtime,
    )
    assert.equal(duringConfirm.ok, false)
    assert.equal(duringConfirm.notStarted, true)
    assert.match(duringConfirm.result, /正忙/)
    assert.equal(log.length, 2)
    f.put(id, cwd, 'CASCADE_RUN_STATUS_RUNNING', 1)
    const busy = await invoke(job(epoch, 3), root, new AbortController().signal, async () => true, runtime)
    assert.equal(busy.ok, false)
    assert.match(busy.result, /正忙/)
    assert.equal(busy.notStarted, true)
    assert.equal(log.length, 2)
    assert.equal(probes, 0, 'independent CLI must not use shared global status for admission')
    // Also check a bound existing separate UUID with stopped service.
    sharedStatus = 'Status: stopped\n'
    const boundId = randomUUID(),
      dir = join(root, 'bound')
    mkdirSync(dir)
    f.put(boundId, dir)
    const boundEpoch = stageBinding(
      root,
      { task: 1, target: 'agy', sender: 'codex', purpose: 'ask', id: boundId, dir },
      f.verify,
    )
    const existing = await invoke(
      job(boundEpoch, 4, 'bound'),
      root,
      new AbortController().signal,
      async () => true,
      { spawn: fakeAgy(boundId, log), verify: f.verify },
    )
    assert.equal(existing.ok, true)
    assert.equal(log[2].args[log[2].args.indexOf('--conversation') + 1], boundId)
    f.put(boundId, dir, 'CASCADE_RUN_STATUS_RUNNING', 1)
    const bbusy = await invoke(
      job(boundEpoch, 5, 'bound'),
      root,
      new AbortController().signal,
      async () => true,
      { spawn: fakeAgy(boundId, log), verify: f.verify },
    )
    assert.equal(bbusy.ok, false)
    assert.equal(log.length, 3)
  } finally {
    f.db.close()
  }
})
test('actual session-bind CLI definitive 403/404 rolls back staging and permits correct scope; JSON outputs are clean', async t => {
  const root = localRoot(t, projectFixtureBase()),
    dir = join(root, 'project')
  mkdirSync(dir)
  const id = randomUUID(),
    outputs = [],
    remote = []
  const options = n => [
    String(n),
    '--to',
    'agy',
    '--from',
    'codex',
    '--purpose',
    'ask',
    '--id',
    id,
    '--dir',
    dir,
    '--confirm-idle',
    '--json',
  ]
  let rejectWith = error(404, 'not_found')
  const runtime = {
    root,
    verify: () => {},
    write: s => outputs.push(s),
    getCall: () => async (p, b) => {
      if (p.startsWith('/session/')) return { sessions: remote }
      if (rejectWith) throw rejectWith
      if (b.enabled) {
        remote.push({
          epoch: b.epoch,
          sender: b.sender,
          purpose: b.purpose,
          kind: 'bound',
          expires: Date.now() + 86400000,
        })
      } else remote.length = 0
      return { updated: true }
    },
  }
  await assert.rejects(sessionCommand('session-bind', options(999), runtime), e => e.status === 404)
  assert.equal(records(root).length, 0)
  rejectWith = error(403, 'wake_forbidden')
  await assert.rejects(sessionCommand('session-bind', options(998), runtime), e => e.status === 403)
  assert.equal(records(root).length, 0)
  rejectWith = null
  await sessionCommand('session-bind', options(1), runtime)
  assert.equal(JSON.parse(outputs.at(-1)).bound, true)
  assert.ok(!outputs.at(-1).includes(id))
  assert.equal(records(root).length, 1)
  await sessionCommand(
    'session-unbind',
    ['1', '--to', 'agy', '--from', 'codex', '--purpose', 'ask', '--json'],
    runtime,
  )
  assert.equal(JSON.parse(outputs.at(-1)).bound, false)
  assert.equal(records(root).length, 1, 'successful history scope is intentionally retained')
  await sessionCommand(
    'session-bind',
    options(1).filter(x => x !== '--json'),
    runtime,
  )
  assert.match(outputs.at(-1), /已绑定/)
  await sessionCommand('session-unbind', ['1', '--to', 'agy', '--from', 'codex', '--purpose', 'ask'], runtime)
  assert.match(outputs.at(-1), /已解绑/)
})
test('ambiguous network retry/stale binding preserves history scope and cannot rebind to a different task', async t => {
  const root = localRoot(t),
    dir = join(root, 'project')
  mkdirSync(dir)
  const selection = { task: 1, target: 'agy', sender: 'codex', purpose: 'ask', id: randomUUID(), dir }
  await assert.rejects(
    registerBinding(
      root,
      selection,
      async () => {
        throw error(404, 'not_found', true)
      },
      () => {},
    ),
  )
  assert.equal(records(root).length, 1)
  await assert.rejects(
    registerBinding(
      root,
      { ...selection, task: 2 },
      async () => ({ updated: true }),
      () => {},
    ),
    /其他工单/,
  )
  const other = { ...selection, id: randomUUID() }
  await assert.rejects(
    registerBinding(
      root,
      other,
      async () => {
        throw error(409, 'stale')
      },
      () => {},
    ),
  )
  assert.equal(records(root).length, 2)
})
test('device API marks a 4xx after transport retry as uncertain; first 4xx is definitive', async t => {
  const original = globalThis.fetch
  t.after(() => (globalThis.fetch = original))
  const call = deviceApi('rw_' + 'a'.repeat(64))
  let requests = 0
  globalThis.fetch = async () => {
    requests++
    if (requests === 1) throw Error('lost response')
    return new Response(JSON.stringify({ error: { code: 'not_found' } }), { status: 404 })
  }
  await assert.rejects(call('/session', {}), e => e.status === 404 && e.uncertain === true)
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: { code: 'wake_forbidden' } }), { status: 403 })
  await assert.rejects(call('/session', {}), e => e.status === 403 && !e.uncertain)
})
test('wake-session-reset normal CLI renders explicit unbind result, not empty claim queue', async t => {
  const { active, call } = await relay(t),
    task = await active(),
    epoch = random()
  await call('agy-device', '/wake-device/session', {
    taskId: task.id,
    sender: 'codex',
    purpose: 'ask',
    sessionMode: 'bound',
    epoch,
    enabled: true,
  })
  let output = ''
  await run(
    ['wake-session-reset', String(task.id), '--to', 'agy', '--purpose', 'ask', '--session', 'bound'],
    () => 'codex',
    'relay-test',
    { send: call, write: v => (output = v) },
  )
  assert.match(output, /解除会话路由/)
  assert.ok(!output.includes('没有可领取'))
  assert.equal((await call('codex', path(task) + '/wakes')).targets[0].sessions, undefined)
})

test('first persistent initial confirmation disconnect retains definite never-started recovery; no second launch', async t => {
  const { active, call } = await relay(t),
    task = await active()
  const first = (await call('codex', path(task) + '/wakes', request(task))).wake
  let pending = null,
    started = false,
    cut = true,
    launched = 0
  const receiver = () =>
    new Delivery({
      actor: 'agy',
      call: async (p, b) => {
        if (cut && started && p === '/next') throw Error('synthetic network loss before confirmation')
        const r = await call('agy-device', '/wake-device' + p, b)
        if (p.endsWith('/start')) started = true
        return r
      },
      read: () => pending,
      write: r => (pending = r),
      clear: () => (pending = null),
      report: () => {},
      invoke: async () => {
        launched++
        return { ok: true, result: 'should not launch' }
      },
    })
  await assert.rejects(receiver().signal(), /network loss/)
  assert.equal(pending?.notStarted, true)
  cut = false
  await receiver().signal()
  assert.equal(launched, 0)
  assert.equal(pending, null)
  assert.equal((await call('codex', '/wakes/' + first.id)).wake.state, 'failed')
  const next = (await call('codex', path(task) + '/wakes', request(task))).wake
  assert.equal(next.sessionFirst, next.id)
  assert.notEqual(next.sessionEpoch, first.sessionEpoch)
})
