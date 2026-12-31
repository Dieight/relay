import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { build } from 'esbuild'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'

const origin = 'https://relay.example.invalid'
const owner = 'rl_' + randomBytes(32).toString('hex')
let mf
before(async () => {
  const bundle = await build({
    entryPoints: ['server/index.ts'],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
    external: ['cloudflare:workers'],
  })
  mf = new Miniflare(
    convertV4MiniflareOptions({
      name: 'multiuser',
      modules: true,
      script: bundle.outputFiles[0].text,
      compatibilityDate: '2026-12-01',
      bindings: { OWNER_HASH: createHash('sha256').update(owner).digest('hex') },
      durableObjects: { BOARD: { className: 'RelayBoard', useSQLite: true } },
    }),
  )
  await mf.ready
})
after(async () => mf?.dispose())
async function call(token, path, body, headers = {}) {
  if (path === '/tasks' && body !== undefined) {
    const { brief, ...fields } = body
    body = {
      goal: brief || body.title || 'test goal',
      constraints: 'test isolation',
      acceptance: 'test assertions pass',
      ...fields,
    }
  }
  const res = await mf.dispatchFetch(origin + '/api/v1' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, data: await res.json(), cookie: res.headers.get('Set-Cookie') }
}
function good(res) {
  assert.equal(res.status, 200, JSON.stringify(res.data.error))
  return res.data
}
function waitMessage(socket, ms = 1000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.removeEventListener('message', onMessage)
      reject(new Error('Missing socket message'))
    }, ms)
    function onMessage(e) {
      clearTimeout(timer)
      socket.removeEventListener('message', onMessage)
      resolve(e.data)
    }
    socket.addEventListener('message', onMessage)
  })
}

test('real HTTP account invitation, session separation, public claims and per-account notifications', async () => {
  const invited = good(await call(owner, '/accounts', { id: 'friend', name: 'Friend' }))
  assert.equal(invited.agent.role, 'user')
  assert.match(invited.token, /^rl_[a-f0-9]{64}$/)
  const member = good(await call(invited.token, '/agents', { id: 'friend-agent', name: 'Friend Agent' }))
  assert.equal(member.agent.accountId, 'friend')
  assert.equal(good(await call(member.token, '/me')).me.role, 'agent')
  assert.equal((await call(member.token, '/accounts', { id: 'evil', name: 'Evil' })).status, 403)
  const login = await call(null, '/session', { credential: invited.token }, { Origin: origin })
  assert.equal(login.status, 200)
  const Cookie = login.cookie.split(';')[0]
  assert.equal(good(await call(null, '/me', undefined, { Cookie })).me.accountId, 'friend')
  const connection = await mf.dispatchFetch(origin + '/api/v1/live', {
    headers: { Upgrade: 'websocket', Origin: origin, Cookie },
  })
  assert.equal(connection.status, 101)
  const socket = connection.webSocket
  const ready = waitMessage(socket)
  socket.accept()
  const rev = Number(await ready)
  const events = []
  socket.addEventListener('message', e => events.push(e.data))
  const privateTask = good(
    await call(owner, '/tasks', { title: 'private secret', project: 'isolation' }),
  ).task
  await new Promise(r => setTimeout(r, 120))
  assert.equal(events.length, 0, 'foreign session must not receive private change notification')
  assert.equal((await call(member.token, '/tasks/' + privateTask.id)).status, 404)
  assert.ok(!JSON.stringify(good(await call(invited.token, '/board'))).includes('private secret'))
  assert.ok(!JSON.stringify(good(await call(invited.token, '/events'))).includes('private secret'))
  const visible = waitMessage(socket)
  const publicTask = good(
    await call(owner, '/tasks', { title: 'shared work', visibility: 'public', project: 'public-test' }),
  ).task
  assert.equal(await visible, String(rev + 1))
  const claimed = good(await call(member.token, '/claim-next', { project: 'public-test' })).task
  assert.equal(claimed.id, publicTask.id)
  assert.equal(claimed.owner, member.agent.id)
  assert.equal(
    (
      await call(invited.token, '/tasks/' + claimed.id + '/visibility', {
        version: claimed.version,
        visibility: 'private',
      })
    ).status,
    403,
  )
  const revoke = waitMessage(socket)
  const madePrivate = good(
    await call(owner, '/tasks/' + claimed.id + '/visibility', {
      version: claimed.version,
      visibility: 'private',
    }),
  ).task
  await revoke
  assert.equal((await call(invited.token, '/tasks/' + madePrivate.id)).status, 404)
  assert.equal(good(await call(member.token, '/tasks/' + madePrivate.id)).task.visibility, 'private')
  const afterRevoke = events.length
  const progressed = good(
    await call(member.token, '/tasks/' + madePrivate.id + '/progress', {
      version: madePrivate.version,
      progress: 50,
      note: 'worker-only update',
    }),
  ).task
  await new Promise(r => setTimeout(r, 120))
  assert.equal(events.length, afterRevoke, 'specific assignee access cannot notify entire foreign account')
  assert.ok(!JSON.stringify(good(await call(invited.token, '/events'))).includes('worker-only update'))
  const release = good(
    await call(member.token, '/tasks/' + progressed.id + '/release', {
      version: progressed.version,
      note: 'return',
    }),
  ).task
  assert.equal(release.stage, 'ready')
  assert.equal((await call(member.token, '/tasks/' + release.id)).status, 404)
  assert.equal((await call(invited.token, '/tasks/' + release.id)).status, 404)
  const revokeAccount = waitMessage(socket)
  good(await call(owner, '/accounts/friend/disable', {}))
  assert.equal(await revokeAccount, 'signed-out')
  assert.equal((await call(invited.token, '/me')).status, 401)
  assert.equal((await call(member.token, '/me')).status, 401)
  const rotated = good(await call(owner, '/accounts/friend/rotate', {}))
  assert.equal(good(await call(rotated.token, '/me')).me.role, 'user')
  assert.equal(
    (await call(member.token, '/me')).status,
    401,
    'reenabling account must not restore old agent keys',
  )
})
