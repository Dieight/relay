import { createHash, randomBytes } from 'node:crypto'
import { build } from 'esbuild'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import assert from 'node:assert/strict'
export const random = () => randomBytes(16).toString('hex')
export const origin = 'https://relay.example.invalid'
let script
export async function fixture(assets, { port = 0, hostname } = {}) {
  const base = hostname ? 'https://' + hostname : origin
  const owner = 'rl_' + random() + random()
  script ??= (
    await build({
      entryPoints: ['server/index.ts'],
      bundle: true,
      format: 'esm',
      write: false,
      platform: 'neutral',
      external: ['cloudflare:workers'],
    })
  ).outputFiles[0].text
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      name: 'wake-test',
      host: '127.0.0.1',
      port,
      ...(assets ? { serviceBindings: { ASSETS: assets } } : {}),
      modules: true,
      script,
      compatibilityDate: '2026-12-01',
      bindings: {
        OWNER_HASH: createHash('sha256').update(owner).digest('hex'),
        ...(hostname ? { RELAY_HOST: hostname } : {}),
      },
      durableObjects: { BOARD: { className: 'RelayBoard', useSQLite: true } },
    }),
  )
  await mf.ready
  const token = { admin: owner }
  async function call(id, path, body, key) {
    const r = await mf.dispatchFetch(base + '/api/v1' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: 'Bearer ' + (token[id] ?? id),
        'Content-Type': 'application/json',
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const value = await r.json()
    if (!r.ok)
      throw Object.assign(new Error(value.error?.message), { status: r.status, code: value.error?.code })
    return value
  }
  const actors = ['codex', 'agy', 'dot', 'dot-review', 'outside']
  for (const id of actors) {
    const data = await call('admin', id === 'outside' ? '/accounts' : '/agents', {
      id,
      name: id,
      role: id === 'dot-review' ? 'reviewer' : 'agent',
    })
    token[id] = data.token
  }
  async function pair(id, replace = false) {
    const data = await call(id, '/wake-pair', { replace })
    assert.equal(data.actor, id)
    assert.match(data.receiverKey, /^rw_[a-f0-9]{64}$/)
    token[id + '-device'] = data.receiverKey
    return data.receiverKey
  }
  await pair('agy')
  await pair('codex')
  async function active(author = 'codex', extra = {}) {
    const { task } = await call(author, '/tasks', {
      title: 'Local verification',
      goal: 'Read the test data',
      constraints: 'No external actions',
      acceptance: 'Write one response',
      project: 'Relay',
      visibility: 'private',
      reviewMode: 'independent',
      reviewLevel: 'oversight',
      reviewer: 'dot-review',
      ...extra,
    })
    return (await call(author, '/tasks/' + task.id + '/claim', { version: task.version })).task
  }
  async function listen(id) {
    const r = await mf.dispatchFetch(base + '/api/v1/wake-device/live', {
      headers: { Authorization: 'Bearer ' + token[id], Upgrade: 'websocket', Origin: base },
    })
    assert.equal(r.status, 101)
    const ws = r.webSocket
    const events = []
    ws.addEventListener('message', e => events.push(e.data))
    ws.accept()
    return { ws, events }
  }
  return { mf, call, token, pair, active, listen }
}
export const handoff = task => ({
  version: task.version,
  to: task.owner === 'agy' ? 'codex' : 'agy',
  done: '准备了本地材料',
  next: '处理指定的静态样例',
  context: '只在独立目录操作',
})
export const ask = (t, to = 'agy') => ({ version: t.version, to, text: '请确认此工单状态' })
export const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
