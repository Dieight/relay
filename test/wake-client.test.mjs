import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { Store } from '../server/store.ts'
import { admin } from '../shared/model.ts'
import { run } from '../public/relay.mjs'
import { Delivery } from '../client/wake-receiver.mjs'
import { argumentsFor, cleanEnvironment, promptFor, reportFor } from '../client/wake-model.mjs'
import { fixture, ask, handoff, delay } from './wake-fixture.mjs'
const setup = async t => {
  const f = await fixture()
  t.after(() => f.mf.dispose())
  return f
}
function cli(f, actor = 'codex') {
  return async (args, input = '') => {
    let result = null
    await run([...args, '--json'], () => actor, 'relay-test', {
      send: f.call,
      write: v => {
        result = JSON.parse(v)
      },
      input: Readable.from([input]),
    })
    return result
  }
}
function receiver(f, actor, handler, override) {
  let saved = null
  const events = []
  const call = (path, b) => f.call(actor + '-device', '/wake-device' + path, b)
  const channel = () =>
    new Delivery({
      actor,
      call: override ? (p, b) => override(call, p, b) : call,
      read: () => saved,
      write: data => {
        saved = data
      },
      clear: () => {
        saved = null
      },
      invoke: handler,
      report: entry => events.push(entry),
    })
  return { events, channel, pending: () => saved }
}
test('CLI sends and reads a wake without posting, supports stdin/key/wait/cancel, and validates intent', async t => {
  const f = await setup(t)
  const cmd = cli(f)
  const active = await f.active()
  const id = String(active.id)
  const args = ['wake', id, '--to', 'agy', '--stdin', '--key', 'wake-1']
  const { wake } = await cmd(args, '{"text":"请报当前版本"}')
  assert.equal(wake.target, 'agy')
  assert.equal(wake.version, active.version)
  assert.equal((await cmd(args, '{"text":"请报当前版本"}')).wake.id, wake.id)
  assert.equal((await cmd(['wakes', id])).wakes.length, 1)
  assert.equal((await cmd(['wake-cancel', String(wake.id)])).wake.state, 'cancelled')
  assert.equal((await cmd(['wake-status', String(wake.id), '--wait', '30'])).wake.state, 'cancelled')
  assert.equal((await cmd(['messages', id])).messages.length, 0)
  assert.deepEqual((await cmd(['show', id, '--full'])).task, active)
  for (const fields of [
    ['comment', id, '--text', '普通', '--wake'],
    ['wake', id, '--to', 'agy', '--takeover'],
    ['handoff', id, '--wake', '--version', '2'],
    ['wake', id, '--wait', '901'],
    ['wakes', id, '--to', 'agy'],
  ]) {
    await assert.rejects(cmd(fields))
  }
  await assert.rejects(cmd(['wake', id, '--stdin'], '{"to":"agy","text":"ok","takeover":"true"}'))
})
test('CLI handoff --wake operates with a fresh version; the target alone gets a claim and response', async t => {
  const f = await setup(t)
  const active = await f.active()
  const cmd = cli(f)
  await f.call('admin', '/tasks/' + active.id + '/wake-authorization', {
    version: active.version,
    to: 'agy',
    enabled: true,
  })
  const { wake, task } = await cmd(
    ['handoff', String(active.id), '--wake', '--stdin'],
    JSON.stringify(handoff(active)),
  )
  assert.equal(task.stage, 'handoff')
  assert.equal(wake.state, 'queued')
  let calls = 0
  const d = receiver(f, 'agy', async ({ task }) => {
    calls++
    assert.equal(task.version, active.version + 2)
    await delay(35)
    return { ok: true, result: '验收结果' }
  })
  const target = d.channel()
  await Promise.all(Array.from({ length: 9 }, () => target.signal()))
  assert.equal(calls, 1)
  assert.equal(d.pending(), null)
  assert.equal((await cmd(['wake-status', String(wake.id)])).wake.result, '验收结果')
  assert.deepEqual(
    d.events.map(e => e.state),
    ['running', 'replied'],
  )
})
for (const mode of ['ask', 'takeover']) {
  for (const phase of ['start', 'confirmation']) {
    test(mode + ' never invokes after revocation during ' + phase, async t => {
      const f = await setup(t)
      const task = await f.active()
      const route = '/tasks/' + task.id
      if (mode === 'takeover')
        await f.call('admin', route + '/wake-authorization', {
          version: task.version,
          to: 'agy',
          enabled: true,
        })
      const { wake } =
        mode === 'ask'
          ? await f.call('codex', route + '/wakes', ask(task))
          : await f.call('codex', route + '/handoff-wake', handoff(task))
      let invoked = 0
      let revoked = false
      const d = receiver(
        f,
        'agy',
        async () => {
          invoked++
          return { ok: true, result: '不应启动' }
        },
        async (call, path, body) => {
          const data = await call(path, body)
          const start = path.endsWith('/start')
          const confirmation = path === '/next' && data.running === wake.id
          if (!revoked && (phase === 'start' ? start : confirmation)) {
            revoked = true
            const { task } = await f.call('admin', route)
            await f.call('admin', route + '/visibility', { version: task.version, visibility: 'public' })
            // A notification arrives while the older successful HTTP response
            // is still in transit. The first check may itself now be stale.
            void target.signal()
          }
          return data
        },
      )
      const target = d.channel()
      await target.signal()
      assert.equal(revoked, true)
      assert.equal(invoked, 0)
      assert.equal(d.pending(), null)
      assert.deepEqual(
        d.events.map(e => e.state),
        ['invalidated'],
      )
      await d.channel().signal()
      assert.equal(invoked, 0)
    })
  }
}
test('a lost notification cannot start cancelled work or prevent the next delivery', async t => {
  const f = await setup(t)
  const a = await f.active()
  const b = await f.active()
  const first = (await f.call('codex', '/tasks/' + a.id + '/wakes', ask(a))).wake
  const second = (await f.call('codex', '/tasks/' + b.id + '/wakes', ask(b))).wake
  const invoked = []
  const d = receiver(
    f,
    'agy',
    async ({ wake }) => {
      invoked.push(wake.id)
      return { ok: true, result: '下一单正常' }
    },
    async (call, path, body) => {
      const data = await call(path, body)
      if (path === '/' + first.id + '/start') {
        await f.call('admin', '/tasks/' + a.id + '/visibility', {
          version: a.version,
          visibility: 'public',
        })
      }
      return data
    },
  )
  await d.channel().signal()
  assert.deepEqual(invoked, [second.id])
  assert.deepEqual(
    d.events.map(e => e.state),
    ['invalidated', 'running', 'replied'],
  )
  assert.equal(d.pending(), null)
})
test('stopping while the start response is in flight prevents invocation and accounts for the reservation', async t => {
  const f = await setup(t)
  const task = await f.active()
  const { wake } = await f.call('codex', '/tasks/' + task.id + '/wakes', ask(task))
  let invoked = 0
  const d = receiver(
    f,
    'agy',
    async () => {
      invoked++
      return { ok: true, result: '不应调用' }
    },
    async (call, path, body) => {
      const data = await call(path, body)
      if (path.endsWith('/start')) target.stop()
      return data
    },
  )
  const target = d.channel()
  await target.signal()
  assert.equal(invoked, 0)
  assert.equal(d.pending(), null)
  assert.equal((await f.call('codex', '/wakes/' + wake.id)).wake.state, 'failed')
})
test('disconnect before final confirmation preserves the interruption receipt and never runs stale work', async t => {
  const f = await setup(t)
  const task = await f.active()
  const { wake } = await f.call('codex', '/tasks/' + task.id + '/wakes', ask(task))
  const invoked = []
  let interrupt = true
  const d = receiver(
    f,
    'agy',
    async ({ wake }) => {
      invoked.push(wake.id)
      return { ok: true, result: '正常' }
    },
    async (call, path, body) => {
      const data = await call(path, body)
      if (interrupt && path === '/next' && data.running === wake.id) {
        interrupt = false
        throw Error('确认时断网')
      }
      return data
    },
  )
  await assert.rejects(d.channel().signal(), /确认时断网/)
  assert.equal(d.pending().id, wake.id)
  assert.deepEqual(invoked, [])
  await d.channel().signal()
  assert.equal((await f.call('codex', '/wakes/' + wake.id)).wake.state, 'failed')
  const { wake: fresh } = await f.call('codex', '/tasks/' + task.id + '/wakes', ask(task))
  const target = d.channel()
  await Promise.all(Array.from({ length: 8 }, () => target.signal()))
  assert.deepEqual(invoked, [fresh.id])
  assert.equal(d.pending(), null)
  assert.equal((await f.call('codex', '/wakes/' + fresh.id)).wake.state, 'replied')
})
test('lost receipt and restarted receiver retry only the cached result, never the model', async t => {
  const f = await setup(t)
  const task = await f.active('agy')
  const { wake } = await f.call('agy', '/tasks/' + task.id + '/wakes', ask(task, 'codex'))
  let calls = 0,
    lost = false
  const d = receiver(
    f,
    'codex',
    async () => {
      calls++
      return { ok: true, result: '只执行了一次' }
    },
    async (call, p, b) => {
      const actual = await call(p, b)
      if (!lost && p.endsWith('/finish')) {
        lost = true
        throw Error('网络断开')
      }
      return actual
    },
  )
  await assert.rejects(d.channel().signal(), /网络断开/)
  assert.equal(d.pending().result, '只执行了一次')
  await d.channel().signal()
  assert.equal(d.pending(), null)
  assert.equal(calls, 1)
  assert.equal((await f.call('agy', '/wakes/' + wake.id)).wake.result, '只执行了一次')
})
test('a rejected reply is replaced locally before retry and cannot stall the next job', async t => {
  const f = await setup(t)
  const enqueue = async () => {
    const task = await f.active()
    return (await f.call('codex', '/tasks/' + task.id + '/wakes', ask(task))).wake
  }
  const first = await enqueue()
  const second = await enqueue()
  const invoked = []
  const invalidReply = 'a'.repeat(2201)
  const attempts = []
  const d = receiver(
    f,
    'agy',
    async ({ wake }) => {
      invoked.push(wake.id)
      return { ok: true, result: wake.id === first.id ? invalidReply : '下一单正常返回' }
    },
    async (call, path, body) => {
      if (path === '/' + first.id + '/finish') {
        attempts.push(body)
        if (attempts.length === 2) throw Error('提交失败说明时离线')
      }
      return call(path, body)
    },
  )
  await assert.rejects(d.channel().signal(), /提交失败说明时离线/)
  assert.equal(d.pending().ok, false)
  assert.match(d.pending().result, /拒绝/)
  await d.channel().signal()
  assert.equal(d.pending(), null)
  assert.deepEqual(invoked, [first.id, second.id])
  assert.equal(attempts.length, 3)
  assert.equal(attempts.filter(a => a.result === invalidReply).length, 1)
  assert.deepEqual(attempts[1], attempts[2])
  assert.equal(attempts[1].run, attempts[0].run)
  const failed = (await f.call('codex', '/wakes/' + first.id)).wake
  assert.equal(failed.state, 'failed')
  assert.equal(failed.result, attempts[1].result)
  assert.equal((await f.call('codex', '/wakes/' + second.id)).wake.result, '下一单正常返回')
})
test('crash after atomic start reports interruption without billing or retrying execution', async t => {
  const f = await setup(t),
    task = await f.active()
  const { wake } = await f.call('codex', '/tasks/' + task.id + '/wakes', ask(task))
  let calls = 0
  const d = receiver(
    f,
    'agy',
    async () => {
      calls++
      return { ok: true, result: 'never' }
    },
    async (call, p, b) => {
      const actual = await call(p, b)
      if (p.endsWith('/start')) throw Error('目标进程退出')
      return actual
    },
  )
  await assert.rejects(d.channel().signal())
  assert.equal(d.pending().id, wake.id)
  await d.channel().signal()
  assert.equal(calls, 0)
  assert.equal((await f.call('codex', '/wakes/' + wake.id)).wake.state, 'failed')
})
test('untrusted task content never chooses local arguments, executable, or inherited credentials', () => {
  const env = cleanEnvironment({
    Path: 'a',
    APPDATA: 'b',
    RELAY_TOKEN: 'c',
    CLOUDFLARE_API_TOKEN: 'd',
    GITHUB_TOKEN: 'e',
    NODE_OPTIONS: 'secret',
    OPENAI_API_KEY: 'g',
  })
  assert.deepEqual(env, { Path: 'a', APPDATA: 'b' })
  const text = 'irrelevant & arbitrary "text"'
  for (const actor of ['codex', 'agy']) {
    const args = argumentsFor(actor, false)
    assert.doesNotMatch(args.join(' '), /dangerously|auto-approve|trust|arbitrary/)
    const prompt = promptFor({
      wake: { mode: 'ask', sender: 'admin', target: actor, text },
      task: { id: 15, title: 'test' },
    })
    assert.equal(JSON.parse(prompt.split('\n').at(-1)).request, text)
    if (actor === 'codex') assert.ok(args.includes('read-only') && args.includes('shell_tool'))
    else assert.ok(args.includes('plan') && args.some(v => v.includes('command(*)')))
  }
  for (const value of [
    'rw_' + 'd'.repeat(64),
    'ghp_' + 'abc-'.repeat(8) + 'def',
    'Bearer ' + 'x'.repeat(50),
    'sk-proj-' + 'q'.repeat(28),
    'BLOCKED 无权限',
    '',
  ]) {
    assert.equal(reportFor(value).ok, false)
  }
  assert.throws(() => argumentsFor('dot-review', true))
})
test('queue TTL, grant expiry and stale work cannot be revived by a retry', () => {
  const db = new DatabaseSync(':memory:')
  const s = new Store((sql, ...args) => db.prepare(sql).all(...args))
  let now = 100000000
  const call = (a, path, body, key = '') =>
    s.run(
      {
        path,
        method: body ? 'POST' : 'GET',
        body: body ?? {},
        key,
        params: new URLSearchParams(),
        fingerprint: JSON.stringify([path, body]),
        issuedHash: 'h' + now,
      },
      a,
      now++,
    )
  const c = call(admin, '/agents', { id: 'codex', name: 'codex' }).agent
  const a = call(admin, '/agents', { id: 'agy', name: 'agy' }).agent
  s.wake.pair(a, 'd', now++, false)
  const { task } = call(c, '/tasks', {
    title: 'qa',
    goal: 'g',
    constraints: 'c',
    acceptance: 'a',
    reviewLevel: 'routine',
    reviewMode: 'public',
  })
  const path = '/tasks/' + task.id
  const { task: current } = call(c, path + '/claim', { version: task.version })
  const { wake } = call(c, path + '/wakes', ask(current), 'offline')
  now += 16 * 60000
  assert.equal(call(c, path + '/wakes', ask(current), 'offline').wake.state, 'expired')
  assert.equal(call(c, '/wakes/' + wake.id).wake.state, 'expired')
  call(admin, path + '/wake-authorization', { version: current.version, enabled: true, to: 'agy' })
  now += 125 * 60000
  const { task: sent } = call(c, path + '/handoff', handoff(current))
  assert.equal(call(c, path + '/wakes', { ...ask(sent), mode: 'takeover' }).wake.state, 'waiting')
  assert.equal(s.wake.deliver('/wake-device/next', 'GET', {}, a, now).next, null)
  db.close()
})
