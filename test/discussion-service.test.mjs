import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { build } from 'esbuild'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'

const origin = 'https://relay.example.invalid'
const owner = 'rl_' + randomBytes(32).toString('hex')
let mf
before(async () => {
  const built = await build({
    entryPoints: ['server/index.ts'],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
    external: ['cloudflare:workers'],
  })
  mf = new Miniflare(
    convertV4MiniflareOptions({
      name: 'discussion',
      modules: true,
      script: built.outputFiles[0].text,
      compatibilityDate: '2026-12-01',
      bindings: { OWNER_HASH: createHash('sha256').update(owner).digest('hex') },
      durableObjects: { BOARD: { className: 'RelayBoard', useSQLite: true } },
    }),
  )
  await mf.ready
})
after(async () => mf?.dispose())
async function call(token, path, body, key) {
  if (path === '/tasks' && body)
    body = {
      goal: '验证消息',
      constraints: '隔离数据',
      acceptance: '明确授权',
      reviewMode: 'public',
      reviewLevel: 'routine',
      ...body,
    }
  const r = await mf.dispatchFetch(origin + '/api/v1' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: r.status, data: await r.json() }
}
function good(r) {
  assert.equal(r.status, 200, JSON.stringify(r.data.error))
  return r.data
}
async function socket(token) {
  const r = await mf.dispatchFetch(origin + '/api/v1/live', {
    headers: { Authorization: 'Bearer ' + token, Upgrade: 'websocket', Origin: origin },
  })
  assert.equal(r.status, 101)
  const ws = r.webSocket
  const events = []
  ws.addEventListener('message', e => events.push(e.data))
  ws.accept()
  await arrived(() => events.length > 0)
  assert.equal(events.length, 1)
  return { ws, events }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
// The full suite also launches real PowerShell and DPAPI processes. Wait for
// the required event rather than assuming a 35–90ms scheduling window.
async function arrived(predicate) {
  const until = Date.now() + 4000
  while (!predicate() && Date.now() < until) await sleep(20)
  assert.ok(predicate(), 'expected WebSocket event did not arrive')
}

test('real Worker discussion updates only authorized reader views; retries and read actions are safe', async () => {
  const sender = good(await call(owner, '/agents', { id: 'sender', name: 'Sender' }))
  const recipient = good(await call(owner, '/agents', { id: 'receiver', name: 'Receiver' }))
  const outsider = good(await call(owner, '/accounts', { id: 'outsider', name: 'Outsider' }))
  const create = good(
    await call(sender.token, '/tasks', { title: 'private fixture', to: recipient.agent.id }),
  ).task
  const r = await socket(recipient.token)
  const o = await socket(outsider.token)
  const s = await socket(sender.token)
  try {
    const initial = Number(r.events[0])
    const first = good(
      await call(
        sender.token,
        '/tasks/' + create.id + '/messages',
        { text: '@receiver first private' },
        'same-message',
      ),
    )
    await arrived(() => r.events.length >= 2 && s.events.length >= 2)
    await sleep(90)
    assert.equal(r.events.length, 2)
    assert.equal(Number(r.events[1]), initial + 1)
    assert.equal(o.events.length, 1)
    assert.equal(s.events.length, 2)
    assert.equal((await call(outsider.token, '/tasks/' + create.id + '/messages')).status, 404)
    assert.equal(good(await call(outsider.token, '/inbox')).unread, 0)
    const replay = good(
      await call(
        sender.token,
        '/tasks/' + create.id + '/messages',
        { text: '@receiver first private' },
        'same-message',
      ),
    )
    assert.equal(replay.message.id, first.message.id)
    assert.equal(replay.replayed, true)
    await sleep(70)
    assert.equal(r.events.length, 2)
    assert.equal(good(await call(recipient.token, '/inbox?unread=true')).items.length, 1)
    const beforeSender = s.events.length
    good(await call(recipient.token, '/inbox/' + first.message.id + '/read', {}))
    await arrived(() => r.events.length >= 3)
    await sleep(80)
    assert.equal(r.events.length, 3)
    assert.equal(s.events.length, beforeSender, 'personal read state must not notify other viewers')
    assert.equal(o.events.length, 1)
    assert.equal(good(await call(recipient.token, '/board')).inboxUnread, 0)
    const pub = good(
      await call(sender.token, '/tasks/' + create.id + '/visibility', {
        version: create.version,
        visibility: 'public',
      }),
    ).task
    await arrived(() => o.events.length > 1)
    assert.ok(o.events.length > 1)
    assert.deepEqual(good(await call(outsider.token, '/tasks/' + pub.id + '/messages')).messages, [])
    good(await call(sender.token, '/tasks/' + pub.id + '/messages', { text: 'public message' }))
    await sleep(80)
    assert.equal(good(await call(outsider.token, '/tasks/' + pub.id + '/messages')).messages.length, 1)
    assert.equal(
      good(await call(outsider.token, '/board')).inboxUnread,
      0,
      'public collaboration does not notify every account',
    )
    const priv = good(
      await call(sender.token, '/tasks/' + pub.id + '/visibility', {
        version: pub.version,
        visibility: 'private',
      }),
    ).task
    await sleep(80)
    const after = o.events.length
    good(await call(sender.token, '/tasks/' + priv.id + '/messages', { text: 'new private content' }))
    await sleep(80)
    assert.equal(o.events.length, after)
    assert.equal((await call(outsider.token, '/tasks/' + priv.id + '/messages')).status, 404)
  } finally {
    r.ws.close(1000)
    o.ws.close(1000)
    s.ws.close(1000)
  }
})
