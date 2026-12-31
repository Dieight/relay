import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { run } from '../public/relay.mjs'

function cli(args, stdin) {
  const calls = []
  const output = []
  const input = Readable.from([typeof stdin === 'string' ? stdin : JSON.stringify(stdin ?? {})])
  const send = async (_, path, body, key) => {
    calls.push({ path, body, key })
    return {
      task: {
        id: 8,
        version: body?.version === undefined ? 4 : body.version + 1,
        owner: 'codex',
        note: body?.note,
        progress: body?.progress,
        handoff: { done: body?.done, next: body?.next, context: body?.context },
        review: { summary: body?.note, feedback: body?.note },
      },
    }
  }
  return run([...args, '--json'], () => null, 'test', {
    send,
    input,
    write: value => output.push(value),
  }).then(() => ({ calls, result: JSON.parse(output[0]) }))
}
test('CLI supports structured UTF-8 handoff on stdin without losing formatting', async () => {
  const payload = {
    version: 3,
    to: 'agy',
    done: '第一行\n第二行 & <code> "中文"',
    next: '检查小屏\n验证无截断',
    progress: 64,
  }
  const { calls, result } = await cli(['handoff', '8', '--stdin', '--key', 'handoff-8'], payload)
  assert.deepEqual(calls, [{ path: '/tasks/8/handoff', body: payload, key: 'handoff-8' }])
  assert.equal(result.task.version, 4)
})
test('CLI rejects ambiguous or unrelated fields and missing preconditions', async () => {
  await assert.rejects(cli(['progress', '8', '--stdin', '--version', '4'], { version: 4 }), /重复指定/)
  await assert.rejects(cli(['handoff', '8', '--stdin'], { token: 'not-accepted' }), /不支持/)
  await assert.rejects(cli(['handoff', '8', '--stdin'], 'bad'), /UTF-8 JSON/)
  await assert.rejects(cli(['complete', '8', '--note', 'done']), /version/)
  await assert.rejects(cli(['progress', '8', '--version', '3', '--next', 'bad']), /不支持/)
  await assert.rejects(cli(['claim', '8', '--version', '0']), /version/)
})
test('CLI keeps explicit versions, fetches a missing claim version and scopes next', async () => {
  const { calls } = await cli(['claim', '8'])
  assert.equal(calls[0].path, '/tasks/8?view=summary')
  assert.equal(calls[1].body.version, 4)
  const explicit = await cli(['progress', '8', '--version', '3', '--note', '继续', '--progress', '0'])
  assert.deepEqual(explicit.calls[0].body, { note: '继续', progress: 0, version: 3 })
  const next = await cli(['next', '--project', '网站', '--another'])
  assert.deepEqual(next.calls[0].body, { project: '网站', another: true })
  assert.equal(next.calls[0].path, '/claim-next')
})

test('CLI issues versioned submit, reviewable, approve, revise and public retarget commands', async () => {
  assert.equal((await cli(['list', 'reviewable'])).calls[0].path, '/tasks?scope=reviewable&view=summary')
  for (const [action, payload] of [
    ['submit', { version: 7, note: '实际交付 A', to: 'admin' }],
    ['complete', { version: 7, note: '兼容旧命令', to: 'admin' }],
    ['approve', { version: 8, note: '已核对' }],
    ['revise', { version: 8, note: '补上手机结果' }],
    ['retargetreview', { version: 8, to: '' }],
  ]) {
    const call = (await cli([action, '8', '--stdin'], payload)).calls[0]
    assert.equal(call.path, '/tasks/8/' + action)
    assert.deepEqual(call.body, payload)
    assert.ok(call.key)
  }
  await assert.rejects(cli(['approve', '8', '--note', '没有版本']), /version/)
})
