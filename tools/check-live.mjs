import { spawnSync } from 'node:child_process'
import { read } from '../client/vault.mjs'
import { api, relayOrigin } from '../public/relay.mjs'
import { WebSocket } from 'ws'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import assert from 'node:assert/strict'

const origin = relayOrigin()
const root = fileURLToPath(new URL('..', import.meta.url))
const latest = []
// The explicit .cmd boundary only carries known, simple control args. All
// mutable fields travel as UTF-8 JSON stdin, never through cmd.exe expansion.
export function command(id, action, args = [], errorCode, payload) {
  assert.ok(['codex', 'agy', 'dot', 'dot-review'].includes(id))
  assert.match(action, /^[a-z][a-z-]*$/)
  assert.ok(
    args.every(arg => typeof arg === 'string' && /^[a-z0-9_-]+$/i.test(arg)),
    'Use JSON stdin for command data',
  )
  const pipe = payload === undefined ? undefined : Buffer.from(JSON.stringify(payload), 'utf8')
  const result = spawnSync(
    process.env.ComSpec || 'cmd.exe',
    ['/d', '/c', id + '-task.cmd', action, ...args, ...(pipe ? ['--stdin'] : []), '--json', '--full'],
    { windowsHide: true, encoding: 'utf8', timeout: 66000, cwd: process.env.USERPROFILE, input: pipe },
  )
  if (errorCode) {
    assert.notEqual(result.status, 0, 'Expected rejected mutation: ' + errorCode)
    assert.equal(JSON.parse(result.stderr).error.code, errorCode)
    return null
  }
  if (result.status !== 0)
    throw new Error(id + ' ' + action + ' failed: ' + String(result.stderr).slice(0, 200))
  const parsed = JSON.parse(result.stdout)
  if (parsed.task)
    console.log(
      id,
      action,
      '#' + parsed.task.id,
      parsed.task.stage,
      'v' + parsed.task.version,
      parsed.task.progress + '%',
    )
  return parsed
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
export function verifyTextAsset(relative, server, disk, receiptHash) {
  // The published-byte checksum remains authoritative. A Windows Git checkout
  // may have CRLF while a hand-edited worktree contains LF. Only when the exact
  // live bytes match the fixed coordinator receipt do we permit this purely
  // newline-level local comparison; changed content still fails.
  if (receiptHash !== undefined) {
    assert.match(receiptHash, /^[a-f0-9]{64}$/)
    assert.equal(digest(server), receiptHash, relative + ' differs from published receipt')
  }
  if (digest(server) !== digest(disk)) {
    assert.ok(receiptHash, relative + ' differs from local build and no release receipt is available')
    const canonical = bytes =>
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).replace(/\r\n/g, '\n')
    assert.equal(canonical(server), canonical(disk), relative + ' content differs from local build')
  }
}
function publishedArtifact() {
  if (!process.env.LOCALAPPDATA) return null
  const file = join(process.env.LOCALAPPDATA, 'RelayWorkspace', 'Release', 'state', 'relay', 'receipt.json')
  if (!existsSync(file)) return null
  const receipt = JSON.parse(readFileSync(file, 'utf8'))
  assert.ok(!receipt.pending && receipt.published?.artifact?.files, 'Release receipt is missing or pending')
  return receipt.published.artifact
}
async function browser(path, cookie, body) {
  const headers = { Origin: origin, 'Content-Type': 'application/json' }
  if (cookie) headers.Cookie = cookie
  return fetch(origin + '/api/v1' + path, {
    method: body ? 'POST' : 'GET',
    headers,
    redirect: 'error',
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25000),
  })
}
async function assets() {
  const check = ['index.html', 'relay.mjs', 'agents.md']
  const artifact = publishedArtifact()
  await Promise.all(
    check.map(async relative => {
      const server = await fetch(origin + '/' + (relative === 'index.html' ? '' : relative), {
        redirect: 'error',
        signal: AbortSignal.timeout(20000),
      })
      assert.equal(server.status, 200)
      const bytes = Buffer.from(await server.arrayBuffer())
      const disk = readFileSync(join(root, 'dist', relative))
      // Cloudflare can insert service scripts in HTML. Verify our content hashes.
      if (relative === 'index.html') {
        assert.ok(server.headers.has('Content-Security-Policy'))
        for (const m of disk.toString().matchAll(/\/assets\/[^"]+/g)) assert.ok(bytes.includes(m[0]))
        for (const ref of artifact?.indexRefs ?? []) assert.ok(bytes.includes(ref))
      } else {
        if (artifact) assert.ok(artifact.files[relative], 'Release receipt missing ' + relative)
        verifyTextAsset(relative, bytes, disk, artifact?.files[relative])
        if (relative === 'agents.md') {
          assert.equal(server.headers.get('Content-Type'), 'text/plain; charset=utf-8')
          assert.match(new TextDecoder('utf-8', { fatal: true }).decode(bytes), /Relay Agent 接入说明/)
        }
      }
    }),
  )
  console.log('Live index, CLI and protocol verified')
}
async function signIn() {
  const r = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'task-board.cmd', 'code'], {
    windowsHide: true,
    cwd: process.env.USERPROFILE,
    encoding: 'utf8',
    timeout: 40000,
  })
  const credential = r.stdout?.match(/rt_[a-f0-9]{32}/)?.[0]
  assert.ok(credential, 'Could not generate a one-time login code')
  const res = await browser('/session', null, { credential })
  assert.equal(res.status, 200)
  const cookie = res.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie?.startsWith('__Host-relay='))
  assert.equal((await res.json()).me.id, 'admin')
  const me = await browser('/me', cookie)
  assert.equal((await me.json()).me.role, 'admin')
  const again = await browser('/session', null, { credential })
  assert.equal(again.status, 401)
  console.log('One-use login and private admin session verified')
  return cookie
}
async function openSocket(cookie) {
  const ws = new WebSocket(origin.replace(/^http/, 'ws') + '/api/v1/live', {
    origin,
    headers: { Cookie: cookie },
    handshakeTimeout: 18000,
  })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.terminate()
      reject(new Error('Missing revision event'))
    }, 20000)
    ws.on('message', data => {
      if (!/^\d+$/.test(data.toString())) return
      latest.push(Number(data.toString()))
      clearTimeout(timer)
      resolve()
    })
    ws.on('error', err => {
      clearTimeout(timer)
      reject(new Error('WebSocket failed: ' + err.message))
    })
  })
  console.log('Authenticated WebSocket connected')
  return ws
}
export async function exercise(owner) {
  const key = 'verify-' + Date.now()
  const project = 'Relay验收'
  const { task: start } = command('codex', 'create', ['--key', key], undefined, {
    title: '双Agent领取与交接验收',
    goal: '核对两个命令行身份、交接记录和状态同步。',
    constraints: '只使用本次验收的测试任务。',
    acceptance: '定向领取和交接成功，版本与历史匹配。',
    project,
    priority: 'low',
    to: 'codex',
  })
  assert.equal(start.title, '双Agent领取与交接验收')
  const id = String(start.id)
  const { task: claimed } = command('codex', 'claim', [id, '--version', '1'])
  assert.equal(claimed.owner, 'codex')
  const { task: step } = command('codex', 'progress', [id], undefined, {
    version: 2,
    note: '已通过身份校验和领取测试。',
    progress: 62,
  })
  assert.equal(step.progress, 62)
  const { task: handoff } = command('codex', 'handoff', [id], undefined, {
    version: 3,
    to: 'agy',
    done: '身份、领取和进度已验证。',
    next: '核对交接内容并完成验收。',
    context: '本机命令行联调，记录保留在归档。',
  })
  assert.equal(handoff.target, 'agy')
  const { task: received } = command('agy', 'claim', [id, '--version', '4'])
  assert.equal(received.owner, 'agy')
  assert.equal(received.progress, 62)
  assert.deepEqual(received.handoff, handoff.handoff)
  command('codex', 'progress', [id], 'not_owner', { version: 5, note: '应拒绝前任领取人写入' })
  const { task: pending } = command('agy', 'submit', [id], undefined, {
    version: 5,
    note: '已接收全部交接内容，进度正确，前任领取人写入已被拒绝。',
    to: 'codex',
  })
  assert.equal(pending.stage, 'review')
  const { task: done } = command('codex', 'approve', [id], undefined, {
    version: pending.version,
    note: '独立复核双身份、交接说明和执行记录。',
  })
  assert.equal(done.progress, 100)
  const { task: archived } = await api(
    owner,
    '/tasks/' + id + '/archive',
    { version: done.version },
    key + '-archive',
  )
  assert.equal(archived.archived, true)
  const history = await api(owner, '/tasks/' + id)
  assert.deepEqual(
    history.events.map(e => e.kind),
    ['archive', 'approve', 'submit', 'claim', 'handoff', 'progress', 'claim', 'create'],
  )
  assert.equal(history.events[4].handoff.next, '核对交接内容并完成验收。')
  console.log('Verified cross-agent task history and archived acceptance #' + id)
  return { id: archived.id, version: archived.version }
}
async function main() {
  const owner = read('admin')
  await assets()
  const unauth = await browser('/board')
  assert.equal(unauth.status, 401)
  assert.ok(unauth.headers.get('cache-control')?.includes('no-store'))
  const actors = (await api(owner, '/agents')).actors
  for (const id of ['codex', 'agy', 'dot']) {
    const { me } = command(id, 'whoami')
    assert.equal(me.id, id)
    assert.equal(me.role, 'agent')
    assert.ok(actors.some(a => a.id === id && a.active))
  }
  console.log('Unauthenticated requests denied. All three CLI identities verified.')
  const cookie = await signIn()
  let socket
  try {
    socket = await openSocket(cookie)
    if (process.argv.includes('--handoff')) {
      await exercise(owner)
      await new Promise(resolve => setImmediate(resolve))
      assert.ok(latest.at(-1) > latest[0], 'No live revision update arrived')
      console.log('Live updates verified', latest.length - 1)
    }
  } finally {
    socket?.close(1000)
    assert.equal((await browser('/logout', cookie, {})).status, 200)
    assert.equal((await browser('/me', cookie)).status, 401)
    console.log('Test session revoked')
  }
}
if (import.meta.main ?? (process.argv[1] && resolve(process.argv[1]) === import.meta.filename))
  main().catch(err => {
    console.error(err.message.replace(/(?:rl_|rt_)[a-f0-9]+/g, '[hidden]'))
    process.exitCode = 1
  })
