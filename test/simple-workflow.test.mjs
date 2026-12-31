import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, realpathSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, sep as pathSep } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fixture, random } from './wake-fixture.mjs'
import { sessionCommand } from '../client/wake.mjs'
import { prepareSession, records, stageBinding } from '../client/wake-sessions.mjs'
import { argumentsFor, promptFor, continuationContext } from '../client/wake-model.mjs'
const path = t => '/tasks/' + t.id
async function setup(t) {
  const f = await fixture()
  t.after(() => f.mf.dispose())
  return f
}
const fields = {
  title: '合成项目受控测试',
  goal: '修改明确文件',
  constraints: '单项目内可逆修改',
  acceptance: '独立复验',
  project: 'Synthetic',
  to: 'agy',
  visibility: 'private',
  workflow: { structured: true },
  reviewMode: 'independent',
  reviewer: 'dot-review',
}
const create = async (f, extra = {}, by = 'admin') =>
  (await f.call(by, '/tasks', { ...fields, ...extra })).task
const claim = async (f, t, by = 'agy') => (await f.call(by, path(t) + '/claim', { version: t.version })).task
const change = async (f, t, op, body = {}, by = 'agy') =>
  (await f.call(by, path(t) + '/' + op, { version: t.version, ...body })).task
const policy = async (f, extra = {}) =>
  (
    await f.call('admin', '/continuation-defaults', {
      project: 'Synthetic',
      owner: 'agy',
      enabled: true,
      revision: 0,
      maxRuns: 3,
      ...extra,
    })
  ).policies.find(p => p.project === 'Synthetic' && p.owner === 'agy')
const proof = {
  commit: 'a'.repeat(40),
  artifactHash: 'b'.repeat(64),
  scope: 'synthetic',
  checks: [{ name: 'local', status: 'passed', result: 'symbolic verified case' }],
}
async function returned(f, t) {
  t = await change(f, t, 'submit', { note: '交付', evidence: proof })
  return change(
    f,
    t,
    'revise',
    {
      note: '请恢复到合成原会话并修复明确问题',
      verification: { ...proof, checks: [{ name: 'independent', status: 'failed', result: '发现测试阻断' }] },
      findings: [{ key: 'synthetic-fix', category: 'product_blocker', note: '具体验收差异' }],
    },
    'dot-review',
  )
}
test('one project-owner default, explicit off, account/visibility/scope/interactive limits and stale policy', async t => {
  const f = await setup(t)
  await assert.rejects(
    f.call('agy', '/continuation-defaults', {
      project: 'Synthetic',
      owner: 'agy',
      enabled: true,
      revision: 0,
    }),
    e => e.status === 403,
  )
  await assert.rejects(f.call('outside', '/continuation-defaults'), e => e.status === 403)
  await assert.rejects(
    f.call('admin', '/continuation-defaults', { project: '通用', owner: 'agy', enabled: true, revision: 0 }),
    e => e.status === 400,
  )
  const old = await create(f)
  assert.equal(old.continuationDefault, undefined)
  let p = await policy(f)
  assert.equal(p.enabled, true)
  assert.equal(p.revision, 1)
  assert.equal((await f.call('admin', '/board')).continuationPolicies[0].project, 'Synthetic')
  assert.equal((await f.call('outside', '/board')).continuationPolicies, undefined)
  const fresh = await create(f)
  assert.equal(fresh.continuationDefault.owner, 'agy')
  assert.equal(fresh.continuationGrant, undefined)
  const active = await claim(f, fresh)
  assert.deepEqual(
    [active.continuationGrant.owner, active.continuationGrant.remaining, active.continuationGrant.by],
    ['agy', 3, 'admin'],
  )
  assert.equal(active.continuationDefault, undefined)
  const oldActive = await claim(f, old)
  assert.equal(oldActive.continuationGrant, undefined)
  for (const extra of [
    { continuationMode: 'off' },
    { visibility: 'public' },
    { project: 'Different' },
    { to: 'codex' },
    { executionPlan: { mode: 'interactive', verification: '独立交互执行必需的测试' } },
    { workflow: undefined },
    { to: '' },
  ]) {
    const x = await create(f, extra)
    assert.equal(x.continuationDefault, undefined, JSON.stringify(extra))
  }
  const stale = await create(f)
  p = await policy(f, { enabled: false, revision: p.revision })
  assert.equal(p.enabled, false)
  const staleActive = await claim(f, stale)
  assert.equal(staleActive.continuationGrant, undefined)
  const durable = (await f.call('agy', path(active))).task
  assert.equal(durable.continuationGrant.remaining, 3)
  await assert.rejects(policy(f, { revision: 1 }), e => e.code === 'stale')
  p = await policy(f, { revision: p.revision })
  const changed = await create(f)
  const edited = await change(f, changed, 'edit', { project: 'Another' }, 'admin')
  assert.equal(edited.continuationDefault, undefined)
  const moved = await claim(f, edited)
  assert.equal(moved.continuationGrant, undefined)
  const other = (
    await f.call('outside', '/tasks', { ...fields, to: '', visibility: 'private', reviewer: '' })
  ).task
  assert.equal(other.continuationDefault, undefined)
  const audit = await f.call('admin', path(active))
  assert.equal(audit.events.find(e => e.kind === 'create').continuationDefault.revision, 1)
  assert.equal(audit.events.find(e => e.kind === 'claim').continuationGrant.remaining, 3)
})
test('one-step exact binding registers actual Worker route, retries without replacing, and returned job uses same epoch only once', async t => {
  const f = await setup(t)
  await policy(f)
  let task = await claim(f, await create(f))
  // The release coordinator builds beneath LocalAppData, intentionally disallowed
  // as an actual project directory. Place only this disposable positive fixture
  // in a unique child of the user's home; never relax the real directory check.
  const base = realpathSync(homedir())
  const root = realpathSync(mkdtempSync(join(base, '.relay-simple-test-')))
  assert.ok(root.startsWith(join(base, '.relay-simple-test-')))
  t.after(() => {
    assert.ok(root.startsWith(join(base, '.relay-simple-test-')))
    rmSync(root, { recursive: true, force: true })
  })
  const repo = join(root, 'repo')
  mkdirSync(repo)
  assert.equal(spawnSync('git', ['init', '-q', repo], { windowsHide: true }).status, 0)
  const dir = realpathSync(repo),
    id = randomUUID()
  const args = [String(task.id), '--to', 'agy', '--id', id, '--dir', dir, '--confirm-idle', '--json']
  const result = []
  const runtime = {
    root,
    getCall: () => (p, b) => f.call('agy-device', '/wake-device' + p, b),
    verify: (target, actualId, actualDir) => {
      assert.equal(target, 'agy')
      assert.equal(actualId, id)
      assert.equal(actualDir, dir)
    },
    write: x => result.push(JSON.parse(x)),
  }
  await sessionCommand('continue-bind', args, runtime)
  const slots = (await f.call('agy-device', '/wake-device/session/' + task.id)).sessions
  const epoch = slots[0].epoch
  assert.equal(slots.length, 1)
  assert.equal(result[0].bound, true)
  assert.equal((await f.call('agy', path(task) + '/wakes')).continuationSessionReady, true)
  await sessionCommand('continue-bind', args, runtime)
  assert.equal(result[1].replayed, true)
  assert.equal((await f.call('agy-device', '/wake-device/session/' + task.id)).sessions[0].epoch, epoch)
  assert.equal(records(root).length, 1)
  assert.equal(JSON.parse(readFileSync(join(root, 'bindings', task.id + '.json'), 'utf8')).dir, dir)
  task = await returned(f, task)
  const choice = await f.call('agy-device', '/wake-device/next-v2', { reviewProtocol: 1 })
  assert.ok(choice.next)
  assert.equal((await f.call('agy-device', '/wake-device/next-v2', { reviewProtocol: 1 })).next, choice.next)
  const run = random()
  const job = await f.call('agy-device', '/wake-device/' + choice.next + '/start', {
    run,
    reviewProtocol: 1,
    sessionProtocol: 1,
  })
  assert.equal(job.wake.sessionEpoch, epoch)
  const prompt = promptFor(job)
  assert.match(prompt, /本轮修改要求/)
  assert.match(prompt, /目标：修改明确文件/)
  assert.doesNotMatch(prompt, /"task":/)
  const long = 'BLOCKED：Permission denied for test command\n' + '详细合成回执。'.repeat(140)
  assert.ok(long.length > 500)
  const finished = await f.call('agy-device', '/wake-device/' + choice.next + '/finish', {
    run,
    ok: false,
    result: long,
  })
  assert.equal(finished.state, 'failed')
  const current = (await f.call('agy', path(task))).task
  assert.equal(current.stage, 'blocked')
  assert.equal(current.wakeReceipt.reason, 'permission')
  assert.equal(current.wakeReceipt.id, choice.next)
  assert.ok(current.note.length < 250)
  assert.equal(current.note, current.blocker)
  const detailed = (await f.call('admin', '/wakes/' + choice.next)).wake
  assert.equal(detailed.result, long)
  const replay = await f.call('agy-device', '/wake-device/' + choice.next + '/finish', {
    run,
    ok: false,
    result: long,
  })
  assert.equal(replay.replayed, true)
  const events = (await f.call('admin', path(task))).events
  assert.equal(events.filter(e => e.kind === 'continuationstart').length, 1)
  assert.equal(events.filter(e => e.kind === 'block').length, 1)
  assert.ok(events.find(e => e.kind === 'block').message.length < 250)
  assert.equal((await f.call('agy-device', '/wake-device/next-v2', { reviewProtocol: 1 })).next, null)
})
test('interactive verification plan is readable, does not grant shell or schedule automatic headless execution', async t => {
  const f = await setup(t)
  await policy(f)
  const plan = {
    mode: 'interactive',
    verification: '打开合成交互项目；请用户核对构建和实机验收，不执行外部动作。',
  }
  let task = await claim(f, await create(f, { executionPlan: plan }))
  assert.deepEqual(task.executionPlan, plan)
  assert.equal(task.continuationGrant, undefined)
  await assert.rejects(
    change(f, task, 'continuationauthorize', { enabled: true, owner: 'agy' }, 'admin'),
    e => e.status === 403,
  )
  task = await returned(f, task)
  assert.equal(task.reviewContinuation.state, 'pending')
  assert.equal((await f.call('agy-device', '/wake-device/next-v2', { reviewProtocol: 1 })).next, null)
  // Run a real benign test in a synthetic worktree as the explicit interactive
  // verifier, not through any wake or arbitrary user command handler.
  const base = realpathSync(process.cwd()),
    scratch = join(base, 'var')
  mkdirSync(scratch, { recursive: true })
  const local = realpathSync(mkdtempSync(join(scratch, 'relay-interactive-')))
  assert.ok(local.startsWith(scratch + pathSep))
  t.after(() => rmSync(local, { recursive: true, force: true }))
  const testSource =
    "import assert from 'node:assert/strict';import test from 'node:test';test('synthetic verification',()=>assert.equal(2+2,4));"
  writeFileSync(join(local, 'verify.test.mjs'), testSource)
  const testEnv = { ...process.env }
  delete testEnv.NODE_TEST_CONTEXT
  const out = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'verify.test.mjs'], {
    cwd: local,
    env: testEnv,
    encoding: 'utf8',
    windowsHide: true,
  })
  assert.equal(out.status, 0)
  assert.match(out.stdout, /pass 1/)
  task = await change(f, task, 'continuationstart', { returnVersion: task.reviewContinuation.returnVersion })
  const e = {
    commit: 'c'.repeat(40),
    artifactHash: createHash('sha256').update(testSource).digest('hex'),
    scope: '合成项目交互验证',
    checks: [{ name: 'independent', status: 'passed', result: '真实本地Node测试1/1通过' }],
  }
  task = await change(f, task, 'submit', { note: '交互测试实际执行完成', evidence: e })
  assert.equal(task.stage, 'review')
  const args = argumentsFor('agy', true, { kind: 'bound', id: randomUUID() })
  assert.equal(JSON.parse(args[args.indexOf('--settings') + 1]).permissions.deny.includes('command(*)'), true)
})
test('compact context only after exact confirmed context, changed constraints restore full context', () => {
  const task = {
    id: 21,
    title: '合成',
    project: 'Synthetic',
    goal: 'G'.repeat(500),
    constraints: 'C'.repeat(500),
    acceptance: 'A'.repeat(500),
    note: '真正的本轮反馈',
  }
  const job = {
    wake: {
      mode: 'takeover',
      target: 'agy',
      sender: 'admin',
      continuation: { round: 2, phase: 'technical' },
    },
    task,
  }
  const first = promptFor(job)
  const known = promptFor(job, continuationContext(task))
  assert.ok(first.length - known.length > 1000)
  assert.match(known, /真正的本轮反馈/)
  assert.doesNotMatch(known, /C{100}/)
  const changed = promptFor(
    { ...job, task: { ...task, constraints: '新的明确条件' } },
    continuationContext(task),
  )
  assert.match(changed, /新的明确条件/)
  assert.doesNotMatch(first, /"task":/)
  assert.match(first, /现行权限/)
})

import { run } from '../public/relay.mjs'
import { Readable } from 'node:stream'
test('CLI carries execution plan and one-task opt-out to real Worker; old server rejected before mutation', async t => {
  const f = await setup(t)
  await policy(f)
  const body = {
    ...fields,
    continuationMode: 'off',
    executionPlan: { mode: 'interactive', verification: '明确合成测试，由用户交互确认' },
  }
  const replies = []
  await run(['create', '--stdin', '--json', '--full'], () => 'admin', 'relay-test', {
    input: Readable.from([JSON.stringify(body)]),
    send: (_, path, body, key) => f.call('admin', path, body, key),
    write: s => replies.push(JSON.parse(s)),
  })
  assert.equal(replies[0].task.continuationDefault, undefined)
  assert.deepEqual(replies[0].task.executionPlan, body.executionPlan)
  let writes = 0
  await assert.rejects(
    run(['create', '--stdin', '--json'], () => 'admin', 'relay-test', {
      input: Readable.from([JSON.stringify(body)]),
      send: (_, path, b) => {
        if (b) writes++
        return { capabilities: { reviewWorkflow: true } }
      },
      write: () => {},
    }),
    /项目默认与执行方式/,
  )
  assert.equal(writes, 0)
})

test('relay-home is the displayed administrator and mention alias, with unchanged internal identity/access', async t => {
  const f = await setup(t)
  const me = await f.call('admin', '/me')
  assert.equal(me.me.name, 'relay-home')
  assert.equal(me.me.id, 'admin')
  const task = await claim(f, await create(f))
  const posted = await f.call('agy', path(task) + '/messages', { text: '@relay-home 请核对合成验证' })
  assert.deepEqual(posted.message.mentions, ['admin'])
  const inbox = await f.call('admin', '/inbox')
  assert.ok(
    inbox.items.some(i => i.taskId === task.id || i.task?.id === task.id || i.message?.taskId === task.id),
  )
  await assert.rejects(
    f.call('outside', path(task) + '/messages', { text: '@relay-home 无权查看' }),
    e => e.status === 404,
  )
})
test('policy and issued Dot task authority cannot survive credential rotation', async t => {
  const f = await setup(t)
  await f.call('admin', '/continuation-defaults', {
    project: 'Synthetic',
    owner: 'dot',
    enabled: true,
    revision: 0,
  })
  const issued = await claim(f, await create(f, { to: 'dot' }), 'dot')
  const waiting = await create(f, { to: 'dot' })
  assert.ok(issued.continuationGrant)
  assert.ok(waiting.continuationDefault)
  const rotated = await f.call('admin', '/agents/dot/rotate', {})
  f.token.dot = rotated.token
  const p = (await f.call('admin', '/continuation-defaults')).policies.find(x => x.owner === 'dot')
  assert.equal(p.enabled, false)
  assert.equal((await f.call('admin', path(issued))).task.continuationGrant, undefined)
  const active = await claim(f, waiting, 'dot')
  assert.equal(active.continuationGrant, undefined)
})

test('only a successfully confirmed exact original context is persisted; failed or changed scope keeps full requirements', () => {
  const scratch = join(realpathSync(process.cwd()), 'var')
  mkdirSync(scratch, { recursive: true })
  const root = realpathSync(mkdtempSync(join(scratch, 'relay-context-')))
  assert.ok(root.startsWith(scratch + pathSep))
  try {
    const dir = join(root, 'repo')
    mkdirSync(dir)
    const canonical = realpathSync(dir)
    const sessionId = randomUUID(),
      epoch = stageBinding(
        root,
        { task: 9, target: 'agy', sender: 'admin', purpose: 'takeover', id: sessionId, dir: canonical },
        () => {},
      )
    const task = {
      id: 9,
      title: '样例',
      project: '合成',
      goal: '原目标',
      constraints: '原边界',
      acceptance: '原验收',
      note: '需要修改',
    }
    const job = {
      wake: {
        id: 1,
        taskId: 9,
        target: 'agy',
        sender: 'admin',
        mode: 'takeover',
        sessionMode: 'bound',
        sessionEpoch: epoch,
        continuation: { round: 1, phase: 'technical' },
      },
      task,
    }
    const load = () => prepareSession(root, job, () => canonical, { verify: () => {} })
    let session = load()
    assert.equal(session.contextHash, null)
    session.capture(sessionId)
    session.complete(false, continuationContext(task))
    session.done()
    session = load()
    assert.equal(session.contextHash, null)
    session.capture(sessionId)
    session.complete(true, continuationContext(task))
    session.done()
    session = load()
    assert.equal(session.contextHash, continuationContext(task))
    assert.match(promptFor(job, session.contextHash), /沿用本会话/)
    session.done()
    assert.match(
      promptFor({ ...job, task: { ...task, goal: '变更目标' } }, continuationContext(task)),
      /变更目标/,
    )
  } finally {
    assert.ok(root.startsWith(scratch + pathSep))
    rmSync(root, { recursive: true, force: true })
  }
})
