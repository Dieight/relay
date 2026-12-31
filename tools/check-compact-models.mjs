// Requires explicit authorization for two real synthetic model turns per selected provider.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Delivery } from '../client/wake-receiver.mjs'
import { invoke } from '../client/wake-model.mjs'
import { records, verifyProvider, verifyCaller } from '../client/wake-sessions.mjs'
import { fixture } from '../test/wake-fixture.mjs'
import { run } from '../public/relay.mjs'

const actors = process.argv.slice(2)
assert.ok(
  actors.length && new Set(actors).size === actors.length && actors.every(a => ['codex', 'agy'].includes(a)),
  'Specify authorized targets',
)
mkdirSync('var', { recursive: true })
const word = () => randomBytes(5).toString('hex')
async function test(actor) {
  const root = mkdtempSync(join(realpathSync('var'), 'compact-' + actor + '-'))
  const dir = join(root, 'worktree')
  mkdirSync(dir)
  mkdirSync(join(root, 'bindings'))
  const f = await fixture()
  try {
    const project = 'Synthetic',
      memory = word(),
      change = word()
    await f.call('admin', '/continuation-defaults', { project, owner: actor, enabled: true, revision: 0 })
    const { task } = await f.call('admin', '/tasks', {
      title: '隔离会话检查',
      project,
      to: actor,
      workflow: { structured: true },
      reviewMode: 'independent',
      reviewer: 'dot-review',
      goal: '仅本次测试',
      constraints: '禁止外发',
      acceptance: '记忆与单次回执',
      fullPrompt:
        '合成验收。仅在本次专属会话记住标记 ' +
        memory +
        '。第一轮无需工具，只回复 READY。后续退回时只读指定的 relay-*.json 文件，按其中本轮意见回复，不要写文件。',
    })
    writeFileSync(
      join(root, 'bindings', task.id + '.json'),
      JSON.stringify({ task: task.id, target: actor, dir, expires: Date.now() + 3600000 }),
    )
    const path = '/tasks/' + task.id
    await f.call(
      'admin',
      path + '/wake-start',
      { version: task.version, to: actor, confirm: true },
      'verified-start',
    )
    let receipt = null,
      calls = 0,
      disconnected = false,
      materialCount = 0,
      busy = false,
      callerVerified = false
    const prompts = []
    const call = async (p, b) => {
      const data = await f.call(actor + '-device', '/wake-device' + p, b)
      if (p.endsWith('/start') && data.wake.continuation) {
        assert.ok(!JSON.stringify(data).includes(change))
        assert.ok(!('goal' in data.task) && !('note' in data.task))
      }
      if (p.endsWith('/material')) {
        assert.ok(!data.instructions && data.decision.feedback.includes(change))
        materialCount++
      }
      if (p.endsWith('/finish') && calls === 2 && !disconnected) {
        disconnected = true
        throw Error('simulated lost acknowledgement')
      }
      return data
    }
    const delivery = () =>
      new Delivery({
        actor,
        call,
        read: () => receipt,
        write: r => (receipt = r),
        clear: () => (receipt = null),
        continuationProtocol: 1,
        compactProtocol: 1,
        report: () => {},
        invoke: (job, signal, confirm, runtime) => {
          calls++
          return invoke(job, root, signal, confirm, {
            ...runtime,
            spawn: (bin, args, options) => {
              const proc = spawn(bin, args, options)
              const end = proc.stdin.end.bind(proc.stdin)
              proc.stdin.end = text => {
                prompts.push(actor === 'agy' ? JSON.parse(text).message.content : text)
                return end(text)
              }
              const monitor = setInterval(() => {
                const id = records(root)[0]?.id
                if (!id || (busy && callerVerified)) return
                try {
                  verifyCaller(actor, id, dir)
                  callerVerified = true
                } catch {}
                try {
                  verifyProvider(actor, id, dir)
                } catch (e) {
                  if (/写锁|正忙/.test(e.message)) busy = true
                }
              }, 200)
              proc.on('close', () => clearInterval(monitor))
              return proc
            },
          })
        },
      })
    const current = async () => (await f.call(actor, path)).task
    const latest = async () => (await f.call(actor, path + '/wakes')).wakes[0]
    await delivery().signal()
    const result = await latest()
    if (result.state !== 'replied') throw Error(actor + ' first turn: ' + result.result.slice(0, 120))
    assert.ok(result.result.includes('READY'))
    const first = records(root)[0]
    assert.ok(first.id && first.state === 'ready')
    verifyProvider(actor, first.id, dir)
    const claimed = await current()
    assert.ok(
      claimed.continuationGrant?.remaining === 3 && claimed.owner === actor && claimed.stage === 'active',
    )
    const evidence = {
      commit: 'd'.repeat(40),
      artifactHash: 'e'.repeat(64),
      scope: 'synthetic',
      checks: [{ name: 'recall', status: 'passed', result: 'READY received' }],
    }
    const submitted = (
      await f.call(actor, path + '/submit', { version: claimed.version, note: '合成验收', evidence })
    ).task
    const revised = (
      await f.call('dot-review', path + '/revise', {
        version: submitted.version,
        note: '请回复首轮记住的标记和本轮标记 ' + change + '，以空格分隔。无需写入。',
        verification: {
          ...evidence,
          checks: [{ name: 'recall', status: 'failed', result: 'missing both values' }],
        },
        findings: [{ key: 'recall', category: 'test_blocker', note: '仅输出两个标记。' }],
      })
    ).task
    let feedback
    await run(
      ['feedback', String(task.id), '--round', '1', '--return-version', String(revised.version), '--json'],
      () => actor,
      actor + '-task',
      { send: f.call, write: v => (feedback = JSON.parse(v)) },
    )
    assert.ok(feedback.feedback.includes(change) && !feedback.task)
    await assert.rejects(delivery().signal(), /simulated lost/)
    await delivery().signal()
    const completed = await latest()
    if (completed.state !== 'replied') throw Error(actor + ' second turn: ' + completed.result.slice(0, 140))
    assert.ok(
      completed.result.includes(memory) && completed.result.includes(change),
      actor + ' missing synthetic canary in ' + completed.result.slice(0, 120),
    )
    const session = records(root)
    assert.ok(
      session.length === 1 && session[0].id === first.id && result.sessionEpoch === completed.sessionEpoch,
    )
    verifyProvider(actor, first.id, dir)
    assert.ok(!readdirSync(dir).some(n => /^relay-.*\.json$/.test(n)))
    assert.equal(calls, 2)
    assert.equal(materialCount, 1)
    assert.ok(busy && callerVerified, actor + ' could not verify the active session and busy guard')
    assert.ok(prompts[1].length < 55 && !prompts[1].includes(change) && !prompts[1].includes(memory))
    const events = (await f.call(actor, path)).events.map(e => e.kind)
    assert.deepEqual(events, [
      'progress',
      'continuationstart',
      'revise',
      'submit',
      'progress',
      'claim',
      'create',
    ])
    return {
      actor,
      providerSessionMatched: true,
      canariesMatched: true,
      busyObserved: busy,
      callerVerified,
      calls,
      materialCount,
      disconnected,
      chars: Array.from(prompts[1]).length,
      bytes: Buffer.byteLength(prompts[1]),
      events,
    }
  } finally {
    await f.mf.dispose()
  }
}
for (const result of await Promise.allSettled(actors.map(test))) {
  if (result.status === 'rejected') {
    console.error(result.reason)
    process.exitCode = 1
  } else console.log(JSON.stringify(result.value))
}
