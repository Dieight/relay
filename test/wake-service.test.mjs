import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture, random, delay, ask, handoff } from './wake-fixture.mjs'

const scope = async t => {
  const f = await fixture()
  t.after(() => f.mf.dispose())
  return f
}
const rejects = (promise, code) =>
  assert.rejects(
    promise,
    e => e.code === code,
    e => e.message,
  )
const route = (t, op = 'wakes') => '/tasks/' + t.id + '/' + op
const device = (w, op = 'start') => '/wake-device/' + w.id + '/' + op
test('only real agents pair their own devices; the receiver is a limited, revocable capability', async t => {
  const { call, token, pair, mf } = await scope(t)
  for (const actor of ['admin', 'dot', 'dot-review', 'outside'])
    await rejects(call(actor, '/wake-pair', {}), 'bearer_only')
  await rejects(pair('agy'), 'already_paired')
  await rejects(call('agy', '/wake-device/next'), 'unauthorized')
  const old = token['agy-device']
  for (const path of ['/me', '/agents', '/tasks', '/inbox']) await rejects(call(old, path), 'unauthorized')
  await rejects(call(old, '/tickets', {}), 'unauthorized')
  await rejects(call(old, '/session', { credential: old }), 'unauthorized')
  await rejects(call(old, '/wake-device/wakes', {}), 'not_found')
  const session = await mf.dispatchFetch('https://relay.example.invalid/api/v1/session', {
    method: 'POST',
    headers: { Origin: 'https://relay.example.invalid', 'Content-Type': 'application/json' },
    body: JSON.stringify({ credential: token.agy }),
  })
  const reply = await mf.dispatchFetch('https://relay.example.invalid/api/v1/wake-pair', {
    method: 'POST',
    headers: {
      Origin: 'https://relay.example.invalid',
      'Content-Type': 'application/json',
      Cookie: session.headers.get('set-cookie').split(';')[0],
    },
    body: '{}',
  })
  assert.equal(reply.status, 403)
  await pair('agy', true)
  await rejects(call(old, '/wake-device/next'), 'unauthorized')
  assert.equal((await call('agy-device', '/wake-device/next')).actor, 'agy')
  await call('agy', '/wake-unpair', {})
  await rejects(call('agy-device', '/wake-device/next'), 'unauthorized')
})
test('ordinary comments, mentions, and task edits never wake; a directed job reaches only its target once', async t => {
  const { call, active, listen } = await scope(t)
  const task = await active()
  const a = await listen('agy-device'),
    b = await listen('codex-device')
  try {
    await delay(40)
    const targets = (await call('codex', route(task))).targets
    assert.deepEqual(targets, [{ id: 'agy', paired: true, online: true }])
    await call('codex', route(task, 'messages'), { text: '@agy ordinary message' })
    await delay(50)
    assert.equal(a.events.length, 1)
    assert.equal(b.events.length, 1)
    const concurrent = await Promise.all(
      Array.from({ length: 8 }, () => call('codex', route(task), ask(task), 'same')),
    )
    assert.equal(new Set(concurrent.map(r => r.wake.id)).size, 1)
    assert.equal(concurrent.filter(r => !r.replayed).length, 1)
    const { wake } = concurrent[0]
    await delay(50)
    assert.equal(a.events.length, 2)
    assert.equal(b.events.length, 1)
    assert.ok(a.events.every(s => /^\d+$/.test(s)))
    assert.equal((await call('agy-device', '/wake-device/next')).next, wake.id)
    await rejects(call('codex', route(task), ask(task)), 'busy')
    await rejects(call('codex', route(task), { ...ask(task), text: 'new' }, 'same'), 'key_reuse')
    await rejects(call('codex-device', device(wake), { run: random() }), 'not_found')
    const runs = Array.from({ length: 6 }, () => random())
    const started = await Promise.allSettled(runs.map(run => call('agy-device', device(wake), { run })))
    assert.equal(started.filter(x => x.status === 'fulfilled').length, 1)
    const run = runs[started.findIndex(x => x.status === 'fulfilled')]
    const replay = await call('agy-device', device(wake), { run })
    assert.equal(replay.wake.state, 'running')
    assert.equal(replay.task.id, task.id)
    assert.ok(!('fullPrompt' in replay.task))
    await rejects(call('codex', '/wakes/' + wake.id + '/cancel', {}), 'busy')
    await rejects(
      call('agy-device', device(wake, 'finish'), { run: random(), ok: true, result: 'sorry' }),
      'stale_run',
    )
    const finish = () => call('agy-device', device(wake, 'finish'), { run, ok: true, result: '只读答复' })
    assert.equal((await finish()).state, 'replied')
    assert.equal((await finish()).replayed, true)
    assert.equal((await call('codex', route(task), ask(task), 'same')).wake.result, '只读答复')
    assert.deepEqual((await call('codex', '/tasks/' + task.id)).task, task)
    assert.equal((await call('agy', '/inbox')).unread, 1)
    assert.equal((await call('agy', route(task, 'messages'))).messages.length, 1)
  } finally {
    a.ws.close()
    b.ws.close()
  }
})
test('scope, closed stages, self-targets, unrelated agents and private data stay protected', async t => {
  const { active, call } = await scope(t)
  const task = await active()
  for (const id of ['codex', 'dot-review', 'dot', 'admin', 'outside', 'shell'])
    await rejects(call('codex', route(task), ask(task, id)), 'invalid')
  for (const id of ['dot-review', 'dot', 'outside'])
    await rejects(call(id, route(task), ask(task)), 'wake_forbidden')
  await rejects(call('codex', route(task), { ...ask(task), text: 'rl_' + 'a'.repeat(64) }), 'invalid')
  await rejects(call('codex', route(task), { ...ask(task), version: 1 }), 'stale')
  await rejects(call('codex', route(task), { ...ask(task), mode: 'takeover' }), 'handoff_required')
  const { wake } = await call('codex', route(task), ask(task), 'original')
  await rejects(call('dot', '/wakes/' + wake.id), 'not_found')
  await rejects(call('agy', '/wakes/' + wake.id + '/cancel', {}), 'forbidden')
  const { task: pub } = await call('codex', route(task, 'visibility'), {
    version: task.version,
    visibility: 'public',
  })
  await rejects(call('codex', route(pub), ask(pub)), 'wake_forbidden')
  await rejects(call('codex', route(task), ask(task), 'original'), 'not_found')
  assert.equal((await call('agy-device', '/wake-device/next')).next, null)
  const { task: priv } = await call('codex', route(pub, 'visibility'), {
    version: pub.version,
    visibility: 'private',
  })
  assert.equal((await call('codex', '/wakes/' + wake.id)).wake.state, 'cancelled')
  const { task: review } = await call('codex', route(priv, 'submit'), {
    version: priv.version,
    note: 'local test',
  })
  await rejects(call('codex', route(review), ask(review)), 'wrong_stage')
  await rejects(call('dot-review', route(review)), 'wake_forbidden')
})
test('reconnecting devices see the latest revision even without another notification', async t => {
  const { active, call, listen } = await scope(t)
  async function reconnect() {
    const { ws, events } = await listen('agy-device')
    try {
      for (let i = 0; i < 100 && !events.length; i++) await delay(10)
      assert.match(events[0], /^\d+$/)
      return Number(events[0])
    } finally {
      ws.close(1000)
    }
  }
  const task = await active()
  const previous = await reconnect()
  const { wake } = await call('codex', route(task), ask(task))
  assert.ok((await reconnect()) > previous)
  assert.equal((await call('agy-device', '/wake-device/next')).next, wake.id)
})
test('offline queues are cancellable, replay-safe, change-sensitive and rate-limited', async t => {
  const { active, call } = await scope(t)
  const task = await active('agy')
  assert.equal((await call('agy', route(task))).targets[0].online, false)
  for (let i = 0; i < 5; i++) {
    const { wake } = await call('agy', route(task), ask(task, 'codex'))
    assert.equal(wake.state, 'queued')
    const path = '/wakes/' + wake.id + '/cancel'
    assert.equal((await call('agy', path, {})).wake.state, 'cancelled')
    assert.equal((await call('agy', path, {})).wake.state, 'cancelled')
    await rejects(call('codex-device', device(wake), { run: random() }), 'not_queued')
  }
  const { wake } = await call('agy', route(task), ask(task, 'codex'))
  const { task: edited } = await call('agy', route(task, 'progress'), {
    version: task.version,
    note: 'continue',
    progress: 20,
  })
  assert.equal((await call('agy', '/wakes/' + wake.id)).wake.state, 'cancelled')
  await rejects(call('agy', route(edited), ask(edited, 'codex')), 'wake_limit')
})
test('takeover requires directed handoff plus explicit versioned authorization, never auto-approves', async t => {
  const { active, call } = await scope(t)
  const task = await active()
  const { task: sent, wake } = await call('codex', route(task, 'handoff-wake'), handoff(task), 'handoff1')
  assert.equal(sent.stage, 'handoff')
  assert.equal(wake.state, 'waiting')
  const run = random()
  assert.equal((await call('agy-device', '/wake-device/next')).next, null)
  await rejects(call('agy-device', device(wake), { run }), 'not_queued')
  const grant = { version: sent.version, to: 'agy', enabled: true }
  for (const a of ['codex', 'agy'])
    await rejects(call(a, route(sent, 'wake-authorization'), grant), 'admin_only')
  await rejects(
    call('admin', route(sent, 'wake-authorization'), { ...grant, version: task.version }),
    'stale',
  )
  await call('admin', route(sent, 'wake-authorization'), grant)
  assert.equal((await call('agy-device', '/wake-device/next')).next, wake.id)
  const received = await call('agy-device', device(wake), { run })
  assert.equal(received.task.version, sent.version + 1)
  assert.equal(received.task.handoff.next, '处理指定的静态样例')
  assert.equal((await call('agy-device', device(wake), { run })).task.version, received.task.version)
  assert.equal((await call('admin', route(task))).grant, null)
  assert.equal((await call('admin', '/tasks/' + task.id)).task.owner, 'agy')
  await call('agy-device', device(wake, 'finish'), { run, ok: true, result: '已生成测试文件' })
  const { task: done, events } = await call('admin', '/tasks/' + task.id)
  assert.equal(done.stage, 'active')
  assert.equal(done.owner, 'agy')
  assert.equal(done.progress, task.progress)
  assert.match(done.note, /已生成测试文件/)
  assert.equal(events.filter(e => e.by === 'agy' && e.kind === 'claim').length, 1)
  assert.equal(
    (await call('codex', route(task, 'handoff-wake'), handoff(task), 'handoff1')).wake.state,
    'replied',
  )
})
test('preapproval is scoped, one-shot, invalidated by edits and revoked on receiver rotation', async t => {
  const { active, call } = await scope(t)
  const task = await active('agy')
  const grant = t =>
    call('admin', route(t, 'wake-authorization'), { version: t.version, to: 'codex', enabled: true })
  await grant(task)
  const { task: edited } = await call('agy', route(task, 'progress'), {
    version: task.version,
    note: 'updated',
    progress: 33,
  })
  assert.equal((await call('admin', route(task))).grant, null)
  await grant(edited)
  const { wake } = await call('agy', route(edited, 'handoff-wake'), handoff(edited))
  assert.equal(wake.state, 'queued')
  await call('admin', '/agents/codex/rotate', {})
  await rejects(call('codex-device', '/wake-device/next'), 'unauthorized')
  assert.equal((await call('agy', '/wakes/' + wake.id)).wake.state, 'cancelled')
  assert.equal((await call('admin', route(task))).grant, null)
})
test('renewal never revives cancelled work and older results preserve manual progress', async t => {
  const { active, call } = await scope(t)
  const task = await active()
  const grant = (t, enabled) =>
    call('admin', route(t, 'wake-authorization'), { version: t.version, to: 'agy', enabled })
  await grant(task, true)
  const { task: sent, wake: cancelled } = await call('codex', route(task, 'handoff-wake'), handoff(task))
  await grant(sent, false)
  await grant(sent, true)
  assert.equal((await call('agy-device', '/wake-device/next')).next, null)
  await rejects(call('agy-device', device(cancelled), { run: random() }), 'not_queued')
  assert.equal((await call('codex', '/wakes/' + cancelled.id)).wake.state, 'cancelled')
  const { wake } = await call('codex', route(sent), { ...ask(sent), mode: 'takeover' })
  const run = random()
  const { task: claimed } = await call('agy-device', device(wake), { run })
  const { task: updated } = await call('agy', route(claimed, 'progress'), {
    version: claimed.version,
    progress: 29,
    note: '刚刚人工更新的进展',
  })
  const receipt = { run, ok: true, result: '在人工更新前开始的工作' }
  await call('agy-device', device(wake, 'finish'), receipt)
  assert.deepEqual((await call('codex', '/tasks/' + task.id)).task, updated)
  assert.equal((await call('codex', '/wakes/' + wake.id)).wake.result, receipt.result)
})
test('failed atomic handoff rolls back, failed execution blocks with evidence and never retries the model', async t => {
  const { active, call, pair } = await scope(t)
  const task = await active()
  await call('agy', '/wake-unpair', {})
  await rejects(call('codex', route(task, 'handoff-wake'), handoff(task)), 'not_paired')
  assert.deepEqual((await call('codex', '/tasks/' + task.id)).task, task)
  await pair('agy')
  await call('admin', route(task, 'wake-authorization'), { version: task.version, to: 'agy', enabled: true })
  const { wake } = await call('codex', route(task, 'handoff-wake'), handoff(task))
  const run = random()
  await call('agy-device', device(wake), { run })
  await call('agy-device', device(wake, 'finish'), { run, ok: false, result: '本机模型未登录' })
  const { task: blocked } = await call('admin', '/tasks/' + task.id)
  assert.equal(blocked.stage, 'blocked')
  assert.match(blocked.blocker, /未登录/)
  assert.equal((await call('agy-device', '/wake-device/next')).next, null)
  await rejects(call('agy-device', device(wake), { run }), 'not_queued')
})
