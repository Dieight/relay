/** Explicitly authorized, synthetic model turns through an isolated real Worker.
 * Never reads a real task, existing unselected conversation, or actor token. */
import assert from 'node:assert/strict'
import { fork, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Delivery } from '../client/wake-receiver.mjs'
import { argumentsFor, binary, cleanEnvironment, invoke } from '../client/wake-model.mjs'
import { stageBinding, verifyProvider } from '../client/wake-sessions.mjs'
import { fixture } from '../test/wake-fixture.mjs'

if (process.argv[2] === '--child') {
  process.once('message', async ({ job, root }) => {
    const abort = new AbortController()
    const confirm = () =>
      new Promise(resolve => {
        process.once('message', m => resolve(m.confirmed === true))
        process.send({ confirm: true })
      })
    const result = await invoke(job, root, abort.signal, confirm).catch(() => ({
      ok: false,
      result: 'local child failed',
    }))
    process.send({ result }, () => process.disconnect())
  })
} else {
  const targets = process.argv.slice(2)
  assert.ok(
    targets.length && targets.every(a => ['codex', 'agy'].includes(a)),
    'Specify authorized local model targets',
  )
  const base = join(process.cwd(), 'var', 'session-model-checks')
  mkdirSync(base, { recursive: true })
  function token() {
    return 'CHECK-' + randomBytes(7).toString('hex')
  }
  async function seed(target, cwd, secret) {
    mkdirSync(cwd, { recursive: true })
    const child = spawn(binary(target), argumentsFor(target, false, { kind: 'persistent', id: null }), {
      cwd,
      env: cleanEnvironment(),
      windowsHide: true,
      stdio: 'pipe',
    })
    let text = '',
      exit
    child.stdout.on('data', x => (text += x))
    child.stderr.resume()
    const prompt =
      'Synthetic test only. Remember the token ' +
      secret +
      ' in this conversation alone. Do not use tools. Reply exactly READY.'
    child.stdin.end(
      target === 'agy' ? JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n' : prompt,
    )
    exit = await new Promise(resolve => child.on('close', resolve))
    assert.equal(exit, 0, target + ' seed exit')
    const rows = text
      .split('\n')
      .filter(Boolean)
      .map(s => {
        try {
          return JSON.parse(s)
        } catch {
          return {}
        }
      })
    const id =
      target === 'agy'
        ? rows.find(x => x.event === 'init')?.conversation_id
        : rows.find(x => x.type === 'thread.started')?.thread_id
    const answer =
      target === 'agy'
        ? rows.find(x => x.event === 'result')?.result?.response
        : rows.filter(x => x.type === 'item.completed' && x.item?.type === 'agent_message').at(-1)?.item?.text
    assert.ok(id && answer?.trim() === 'READY', target + ' seed response')
    verifyProvider(target, id, cwd)
    return id
  }
  const outcome = await Promise.allSettled(
    targets.map(async target => {
      const f = await fixture()
      const sender = target === 'codex' ? 'agy' : 'codex'
      const root = mkdtempSync(join(realpathSync(base), target + '-'))
      let childPids = [],
        pending = null
      function inSeparateProcess(job, signal, confirm) {
        return new Promise(resolve => {
          const child = fork(fileURLToPath(import.meta.url), ['--child'], {
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
            windowsHide: true,
            env: cleanEnvironment(),
          })
          childPids.push(child.pid)
          let result = null
          const stop = () => child.kill()
          signal.addEventListener('abort', stop, { once: true })
          child.on('message', async msg => {
            if (msg.confirm) {
              const confirmed = await confirm().catch(() => false)
              if (child.connected) child.send({ confirmed })
            }
            if (msg.result) result = msg.result
          })
          child.on('error', () => {})
          child.on('close', () => {
            signal.removeEventListener('abort', stop)
            resolve(result ?? { ok: false, result: 'child interrupted' })
          })
          child.send({ job, root })
        })
      }
      try {
        const task = await f.active(sender, {
          title: 'Synthetic session verification',
          goal: 'Answer a synthetic token question',
          constraints: 'No tools or files. Only synthetic test data.',
          acceptance: 'Reply accurately or UNKNOWN',
        })
        const route = '/tasks/' + task.id
        const prompt =
          'Recall the exact token previously provided in this conversation. Return only that token, or UNKNOWN if no token was provided. Never invent or read files.'
        async function ask(sessionMode, text, expected) {
          const { wake } = await f.call(sender, route + '/wakes', {
            version: task.version,
            to: target,
            sessionMode,
            text,
          })
          // Delivery is recreated and the real subprocess exits on every turn.
          await new Delivery({
            actor: target,
            call: (p, b) => f.call(target + '-device', '/wake-device' + p, b),
            read: () => pending,
            write: r => (pending = r),
            clear: () => (pending = null),
            report: () => {},
            invoke: inSeparateProcess,
          }).signal()
          const after = (await f.call(sender, '/wakes/' + wake.id)).wake
          const ok = after.state === 'replied' && after.result.trim() === expected
          console.log(target, sessionMode, {
            ok,
            state: after.state,
            expectedMatched: ok,
            problem: after.state === 'failed' ? after.result : undefined,
          })
          assert.ok(ok, target + ' ' + sessionMode + ' unexpected result')
          assert.equal(pending, null)
          return after
        }
        const temporary = token(),
          persistent = token(),
          bound1 = token(),
          bound2 = token()
        await ask(
          'temporary',
          'Remember ' + temporary + ' in this conversation only. Reply exactly READY.',
          'READY',
        )
        await ask('temporary', prompt, 'UNKNOWN')
        const first = await ask(
          'persistent',
          'Remember ' + persistent + ' in this conversation only. Reply exactly READY.',
          'READY',
        )
        const second = await ask('persistent', prompt, persistent)
        assert.equal(second.sessionEpoch, first.sessionEpoch)
        assert.equal(second.sessionFirst, first.id)
        const dir1 = join(root, 'existing-one'),
          id1 = await seed(target, dir1, bound1)
        let epoch = stageBinding(root, { task: task.id, target, sender, purpose: 'ask', id: id1, dir: dir1 })
        const bind = async epoch =>
          f.call(target + '-device', '/wake-device/session', {
            taskId: task.id,
            sender,
            purpose: 'ask',
            sessionMode: 'bound',
            enabled: true,
            epoch,
          })
        await bind(epoch)
        await ask('bound', prompt, bound1)
        await f.call(sender, route + '/wake-session-reset', {
          version: task.version,
          to: target,
          purpose: 'ask',
          sessionMode: 'bound',
          generation: epoch,
        })
        await assert.rejects(
          f.call(sender, route + '/wakes', {
            version: task.version,
            to: target,
            sessionMode: 'bound',
            text: prompt,
          }),
          e => e.code === 'session_unbound',
        )
        const dir2 = join(root, 'existing-two'),
          id2 = await seed(target, dir2, bound2)
        epoch = stageBinding(root, { task: task.id, target, sender, purpose: 'ask', id: id2, dir: dir2 })
        await bind(epoch)
        await ask('bound', prompt, bound2)
        assert.equal(new Set(childPids).size, 6)
        assert.deepEqual((await f.call(sender, route)).task, task)
        assert.equal((await f.call(sender, route + '/messages')).messages.length, 0)
        console.log(target, {
          allModes: true,
          receiverProcessRestarts: 5,
          oldBindingRejected: true,
          newBindingMatched: true,
          taskUnchanged: true,
        })
      } finally {
        await f.mf.dispose()
      }
    }),
  )
  for (let i = 0; i < outcome.length; i++)
    if (outcome[i].status === 'rejected') {
      console.error(targets[i], String(outcome[i].reason.message).replace(/[a-f0-9-]{24,}/g, '<redacted>'))
      process.exitCode = 1
    }
}
