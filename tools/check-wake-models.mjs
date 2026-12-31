// Optional. Run only after authorizing two real, billed local model turns.
// Relay and all task credentials are isolated Miniflare fixtures.
import { readFileSync, existsSync, realpathSync, mkdirSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { Delivery } from '../client/wake-receiver.mjs'
import { invoke } from '../client/wake-model.mjs'
import { fixture, random } from '../test/wake-fixture.mjs'
import assert from 'node:assert/strict'
import { instancePath } from '../client/config.mjs'
const persistent = process.argv.includes('--persistent')
const list = process.argv.slice(2).filter(x => x !== '--persistent')
if (!list.length || !list.every(a => ['codex', 'agy'].includes(a)))
  throw Error('请明确指定已授权实测的模型 codex 或 agy')
const base = join(instancePath('wake'), 'local-checks')
mkdirSync(base, { recursive: true })
for (const target of list) {
  const { call, active, mf } = await fixture()
  const root = mkdtempSync(join(realpathSync(base), 'verify-'))
  try {
    const by = target === 'codex' ? 'agy' : 'codex'
    const value = 'OK-' + random().slice(0, 10)
    const task = await active(by, {
      title: 'Relay 本机接手回归',
      goal: '按定向交接创建一个小文本文件',
      constraints:
        '仅可在当前独立测试目录中创建一份文件。禁止网络、命令、其他工具及读取其它文件，使用内置文件写入工具。',
      acceptance: '文件名是 result.md，正文为交接给出的校验词。',
    })
    const path = '/tasks/' + task.id
    await call('admin', path + '/wake-authorization', { version: task.version, to: target, enabled: true })
    const { wake } = await call(by, path + '/handoff-wake', {
      version: task.version,
      to: target,
      ...(persistent ? { sessionMode: 'persistent' } : {}),
      done: '当前目录为空',
      next: '使用内置文件编辑工具创建 result.md，唯一内容为 ' + value + '。不要调用命令或其他代理。',
    })
    assert.equal(wake.state, 'queued')
    let pending = null
    const channel = new Delivery({
      actor: target,
      call: (p, b) => call(target + '-device', '/wake-device' + p, b),
      read: () => pending,
      write: v => {
        pending = v
      },
      clear: () => {
        pending = null
      },
      invoke: (job, signal, confirm) => invoke(job, root, signal, confirm),
      report: entry => console.log(target, entry.state),
    })
    await channel.signal()
    const delivered = (await call(by, '/wakes/' + wake.id)).wake
    const { task: after } = await call('admin', path)
    const result = join(
      root,
      'work',
      String(task.id),
      persistent ? wake.sessionEpoch : String(wake.id),
      'result.md',
    )
    const match = existsSync(result) && readFileSync(result, 'utf8').trim() === value
    console.log(target, {
      stage: after.stage,
      owner: after.owner,
      exactArtifact: match,
      version: after.version,
      state: delivered.state,
    })
    if (!match) console.log('诊断', delivered.result.slice(0, 180).replace(/[\w-]{22,}/g, '…'))
    assert.equal(after.owner, target)
    assert.equal(after.stage, 'active')
    assert.equal(delivered.state, 'replied')
    assert.equal(match, true)
    assert.equal((await call(target + '-device', '/wake-device/next')).next, null)
  } finally {
    await mf.dispose()
  }
}
