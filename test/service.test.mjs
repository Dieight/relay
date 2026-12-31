import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { build } from 'esbuild'
import { Readable } from 'node:stream'
import { run as cli } from '../public/relay.mjs'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'

const example = { goal: '验证构建', constraints: '在本地测试', acceptance: '可观察的验证结果' }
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
      name: 'test',
      modules: true,
      script: bundle.outputFiles[0].text,
      compatibilityDate: '2026-12-01',
      bindings: { OWNER_HASH: createHash('sha256').update(owner).digest('hex') },
      durableObjects: { BOARD: { className: 'RelayBoard', useSQLite: true } },
      serviceBindings: {
        ASSETS: request => {
          const path = new URL(request.url).pathname
          if (path === '/agents.md')
            return new Response(readFileSync('public/agents.md'), {
              headers: { 'Content-Type': 'text/markdown' },
            })
          return new Response('<h1>Relay</h1>', { headers: { 'Content-Type': 'text/html' } })
        },
      },
    }),
  )
  await mf.ready
})
after(async () => {
  await mf?.dispose()
})
async function call(token, path, body, extra = {}) {
  const headers = { 'Content-Type': 'application/json', ...extra }
  if (token) headers.Authorization = 'Bearer ' + token
  const res = await mf.dispatchFetch(origin + '/api/v1' + path, {
    headers,
    method: body === undefined ? 'GET' : 'POST',
    body: JSON.stringify(body),
  })
  assert.match(res.headers.get('Cache-Control') ?? '', /no-store/)
  const data = await res.json()
  return { status: res.status, data, cookie: res.headers.get('set-cookie') }
}
function good(response) {
  assert.equal(response.status, 200, JSON.stringify(response.data.error))
  return response.data
}

test('Agent protocol is delivered as inline UTF-8 text without changing its bytes', async () => {
  const page = await mf.dispatchFetch(origin + '/agents.md')
  assert.equal(page.status, 200)
  assert.equal(page.headers.get('Content-Type'), 'text/plain; charset=utf-8')
  assert.equal(page.headers.get('Cache-Control'), 'no-cache')
  assert.equal(page.headers.get('X-Content-Type-Options'), 'nosniff')
  const data = Buffer.from(await page.arrayBuffer())
  assert.deepEqual(data, readFileSync('public/agents.md'))
  assert.match(new TextDecoder('utf-8', { fatal: true }).decode(data), /Relay Agent 接入说明/)
  const index = await mf.dispatchFetch(origin + '/')
  assert.match(index.headers.get('Content-Type'), /^text\/html/)
})

test('real Worker / DO routing, cookie origin, one-time login and explicit logout', async () => {
  assert.equal((await call(null, '/board')).status, 401)
  assert.equal((await call(null, '/tasks', {})).status, 403)
  const { ticket } = good(await call(owner, '/tickets', {}))
  assert.ok(ticket.startsWith('rt_'))
  const login = () => call(null, '/session', { credential: ticket }, { Origin: origin })
  const [a, b] = await Promise.all([login(), login()])
  assert.deepEqual([a.status, b.status].sort(), [200, 401])
  const success = a.cookie ? a : b
  assert.equal(success.data.me.role, 'admin')
  assert.match(success.cookie, /HttpOnly; Secure; SameSite=Strict/)
  const Cookie = success.cookie.split(';')[0]
  assert.equal(good(await call(null, '/me', undefined, { Cookie })).me.role, 'admin')
  assert.equal(
    (await call(null, '/agents', { id: 'test', name: 'x' }, { Cookie, Origin: 'https://example.org' }))
      .status,
    403,
  )
  assert.equal((await call(null, '/agents', { id: 'test', name: 'x' }, { Cookie })).status, 403)
  assert.equal((await call(null, '/tickets', {}, { Origin: origin, Cookie })).status, 403)
  assert.equal((await call(null, '/logout', {}, { Origin: origin, Cookie })).status, 200)
  assert.equal((await call(null, '/me', undefined, { Cookie })).status, 401)
})
test('signing in as a different member never lets an old tab submit under the new identity', async () => {
  const user = good(await call(owner, '/agents', { id: 'tabs', name: 'Tabs' }))
  const old = await call(null, '/session', { credential: user.token }, { Origin: origin })
  const prior = old.cookie.split(';')[0]
  const { ticket } = good(await call(owner, '/tickets', {}))
  const fresh = await call(null, '/session', { credential: ticket }, { Origin: origin, Cookie: prior })
  const Cookie = fresh.cookie.split(';')[0]
  assert.equal((await call(null, '/me', undefined, { Cookie: prior })).status, 401)
  const guard = { Cookie, Origin: origin, 'X-Relay-Actor': 'tabs' }
  const stale = await call(null, '/tasks', { title: 'wrong actor' }, guard)
  assert.equal(stale.status, 401)
  assert.equal(stale.data.error.code, 'identity_changed')
  assert.equal((await call(null, '/logout', {}, guard)).status, 401)
  assert.equal(good(await call(null, '/me', undefined, { Cookie, 'X-Relay-Actor': 'admin' })).me.id, 'admin')
  assert.equal(good(await call(owner, '/tasks')).tasks.length, 0)
})
test('twenty concurrent claims yield one winner and one history entry, then safe handoff', async () => {
  const actors = await Promise.all(
    ['alpha', 'beta'].map(async id => good(await call(owner, '/agents', { id, name: id }))),
  )
  const { task } = good(await call(owner, '/tasks', { title: '同时领取', ...example, reviewMode: 'public' }))
  const actions = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      call(actors[i % 2].token, '/tasks/' + task.id + '/claim', { version: task.version }),
    ),
  )
  assert.equal(actions.filter(r => r.status === 200).length, 1)
  assert.equal(actions.filter(r => r.status === 409 && r.data.error.code === 'stale').length, 19)
  const record = good(await call(owner, '/tasks/' + task.id))
  assert.equal(record.events.filter(e => e.kind === 'claim').length, 1)
  const winner = actors.find(a => a.agent.id === record.task.owner)
  const next = actors.find(a => a !== winner)
  const route = '/tasks/' + task.id
  assert.equal((await call(next.token, route + '/progress', { version: 2, note: 'forbidden' })).status, 403)
  assert.equal((await call(winner.token, route + '/handoff', { version: 2, done: '未写下一步' })).status, 400)
  good(
    await call(winner.token, route + '/handoff', {
      version: 2,
      to: next.agent.id,
      done: '已部署',
      next: '验证并合入',
      progress: 65,
    }),
  )
  const received = good(await call(next.token, '/claim-next', {}))
  assert.equal(received.task.handoff.next, '验证并合入')
  assert.equal(received.task.progress, 65)
  const submitted = good(await call(next.token, route + '/complete', { version: 4, note: '核对完成' }))
  assert.equal(submitted.task.stage, 'review')
  good(await call(winner.token, route + '/approve', { version: 5, note: '独立验收通过' }))
  assert.equal((await call(winner.token, '/agents', { name: 'bad', id: 'bad' })).status, 403)
  const session = await call(null, '/session', { credential: next.token }, { Origin: origin })
  const Cookie = session.cookie.split(';')[0]
  good(await call(owner, '/agents/' + next.agent.id + '/disable', {}))
  assert.equal((await call(next.token, '/me')).status, 401)
  assert.equal((await call(null, '/me', undefined, { Cookie })).status, 401)
})
test('live revision channel is authenticated, read-only and closed on credential reset', async () => {
  const { token } = good(await call(owner, '/agents', { id: 'watcher', name: 'Watcher' }))
  const signIn = await call(null, '/session', { credential: token }, { Origin: origin })
  const Cookie = signIn.cookie.split(';')[0]
  const open = (headers = {}) =>
    mf.dispatchFetch(origin + '/api/v1/live', {
      headers: { Upgrade: 'websocket', Origin: origin, ...headers },
    })
  const anonymous = await open()
  assert.equal(anonymous.status, 401)
  const response = await open({ Cookie })
  assert.equal(response.status, 101)
  const socket = response.webSocket
  function receive(kind) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Missing socket ' + kind)), 3000)
      socket.addEventListener(
        kind,
        event => {
          clearTimeout(timer)
          resolve(event)
        },
        { once: true },
      )
    })
  }
  const ready = receive('message')
  socket.accept()
  const from = Number((await ready).data)
  const next = receive('message')
  good(await call(owner, '/agents', { id: 'socket2', name: 'Socket 2' }))
  assert.equal((await next).data, String(from + 1))
  const revoked = receive('message')
  good(await call(owner, '/agents/watcher/rotate', {}))
  assert.equal((await revoked).data, 'signed-out')
  socket.close(1000)
  assert.equal((await call(null, '/me', undefined, { Cookie })).status, 401)
})
test('concurrent idempotent submissions and distinct automatic selections', async () => {
  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      call(owner, '/tasks', { title: '不要创建八次', ...example }, { 'Idempotency-Key': 'one-request' }),
    ),
  )
  assert.equal(results.filter(r => good(r).replayed).length, 7)
  const a = good(await call(owner, '/agents', { id: 'robot1', name: 'robot1' }))
  const b = good(await call(owner, '/agents', { id: 'robot2', name: 'robot2' }))
  good(await call(owner, '/tasks', { title: '另一项', ...example }))
  const claims = await Promise.all([a, b].map(m => call(m.token, '/claim-next', {})))
  assert.notEqual(good(claims[0]).task.id, good(claims[1]).task.id)
  assert.equal((await call(owner, '/tasks', { title: 'x'.repeat(50000) })).status, 413)
  assert.equal((await call(owner, '/tasks', {}, { 'Content-Type': 'text/plain' })).status, 415)
})

test('independent HTTP reviewers racing a public submission get exactly one audited decision; keyed repeat is replayed', async () => {
  const impl = good(await call(owner, '/agents', { id: 'rvimpl', name: 'Review implementer' }))
  const rA = good(await call(owner, '/agents', { id: 'rva', name: 'Reviewer A' }))
  const a = good(
    await call(owner, '/tasks', {
      title: '公开审阅并发验收',
      reviewMode: 'public',
      goal: '复验',
      constraints: '独立环境',
      acceptance: '单一结论',
      to: 'rvimpl',
    }),
  ).task
  const path = '/tasks/' + a.id
  const claimed = good(await call(impl.token, path + '/claim', { version: a.version })).task
  const submission = { version: claimed.version, note: '验收记录 A，浏览器与 CLI 均可复核' }
  const s = good(await call(impl.token, path + '/submit', submission, { 'Idempotency-Key': 'review-submit' }))
  const repeat = good(
    await call(impl.token, path + '/submit', submission, { 'Idempotency-Key': 'review-submit' }),
  )
  assert.equal(repeat.replayed, true)
  assert.equal(s.task.stage, 'review')
  assert.equal(
    good(await call(impl.token, '/tasks?scope=reviewable')).tasks.some(t => t.id === a.id),
    false,
  )
  const version = s.task.version
  const calls = await Promise.all([
    call(owner, path + '/approve', { version, note: '复验结果通过' }),
    call(rA.token, path + '/revise', { version, note: '补截图' }),
  ])
  assert.deepEqual(calls.map(x => x.status).sort(), [200, 409])
  assert.equal(calls.find(x => x.status === 409).data.error.code, 'stale')
  const { task, events } = good(await call(owner, path))
  assert.ok(['done', 'active'].includes(task.stage))
  assert.equal(events.filter(e => ['approve', 'revise'].includes(e.kind)).length, 1)
  assert.equal(events.filter(e => e.kind === 'submit').length, 1)
})

test('CLI create/edit/show exercise the real Worker, SQLite and HTTP validation with optional prompt', async () => {
  const agent = good(await call(owner, '/agents', { id: 'struct-author', name: '描述测试' }))
  const send = async (token, path, body, key) =>
    good(await call(token, path, body, key ? { 'Idempotency-Key': key } : {}))
  const invoke = async (args, stdin) => {
    let output
    await cli(args, () => agent.token, 'relay', {
      send,
      input: Readable.from([JSON.stringify(stdin ?? {})]),
      write: v => {
        output = v
      },
    })
    return output
  }
  const invalid = await call(agent.token, '/tasks', { title: '只有标题' })
  assert.equal(invalid.status, 400)
  assert.match(invalid.data.error.message, /goal.*constraints.*acceptance/)
  const raw = '  保留 "原样" \r\n    缩进\n'
  const create = JSON.parse(
    await invoke(['create', '--stdin', '--json', '--full'], { title: '合同回归', ...example }),
  ).task
  assert.equal(create.fullPrompt, '')
  const edit = JSON.parse(
    await invoke([
      'edit',
      String(create.id),
      '--version',
      String(create.version),
      '--full-prompt',
      raw,
      '--full',
      '--json',
    ]),
  ).task
  assert.equal(edit.fullPrompt, raw)
  assert.equal(edit.goal, example.goal)
  const shown = await invoke(['show', String(create.id), '--full'])
  for (const label of ['目标', '边界条件', '验收结果', '全量提示词']) assert.ok(shown.includes(label), label)
  assert.match(shown, /缩进/)
  const missing = await call(agent.token, '/tasks/' + create.id + '/edit', {
    version: edit.version,
    constraints: ' \n ',
  })
  assert.equal(missing.status, 400)
  assert.match(missing.data.error.message, /constraints/)
  const stale = await call(agent.token, '/tasks/' + create.id + '/edit', {
    version: create.version,
    goal: '旧版本',
  })
  assert.equal(stale.status, 409)
  const later = good(await call(agent.token, '/tasks/' + create.id)).task
  assert.deepEqual(later, edit)
  await assert.rejects(
    invoke(['create', '--title', '仅有目标', '--goal', '真实目标']),
    /constraints.*acceptance/,
  )
  await assert.rejects(invoke(['create', '--brief', '老格式']), /只读/)
  await assert.rejects(
    invoke(['edit', String(create.id), '--version', String(edit.version), '--full-prompt', 'A', '--stdin'], {
      fullPrompt: 'B',
    }),
    /重复指定/,
  )
})

test('review-only credential and explicit Dot self-review exercise actual Worker and CLI entry', async () => {
  const dot = good(await call(owner, '/agents', { id: 'dot', name: 'Dot' }))
  const review = good(
    await call(owner, '/agents', { id: 'dot-review', name: '独立复验身份', role: 'reviewer' }),
  )
  assert.equal(good(await call(review.token, '/me')).me.role, 'reviewer')
  let output
  const invoke = async (token, args, payload) => {
    await cli(args, () => token, 'relay', {
      input: Readable.from([JSON.stringify(payload ?? {})]),
      write: v => {
        output = v
      },
      send: async (auth, path, body, key) =>
        good(await call(auth, path, body, key ? { 'Idempotency-Key': key } : {})),
    })
    return output
  }
  const a = JSON.parse(
    await invoke(dot.token, [
      'create',
      '--title',
      '独立验收',
      '--goal',
      '实现',
      '--constraints',
      '边界',
      '--acceptance',
      '复验',
      '--review-mode',
      'independent',
      '--reviewer',
      'dot-review',
      '--json',
    ]),
  ).task
  assert.equal(a.reviewPlan.to, 'dot-review')
  const path = '/tasks/' + a.id
  assert.equal((await call(review.token, path)).status, 404)
  assert.equal((await call(review.token, '/claim-next', {})).status, 403)
  const b = good(await call(dot.token, path + '/claim', { version: a.version })).task
  const s = good(await call(dot.token, path + '/submit', { version: b.version, note: '独立复核证据' })).task
  assert.equal(s.review.to, 'dot-review')
  assert.equal(
    (await call(dot.token, path + '/approve', { version: s.version, note: '不应自审' })).status,
    403,
  )
  assert.equal(JSON.parse(await invoke(review.token, ['list', 'reviewable', '--json'])).tasks[0].id, a.id)
  const verdict = JSON.parse(
    await invoke(review.token, [
      'approve',
      String(a.id),
      '--version',
      String(s.version),
      '--note',
      '独立复测通过',
      '--json',
    ]),
  ).task
  assert.equal(verdict.stage, 'done')
  assert.equal(verdict.review.decidedBy, 'dot-review')
  assert.equal((await call(review.token, path)).status, 404)
  const self = JSON.parse(
    await invoke(dot.token, ['create', '--stdin', '--json'], {
      ...example,
      title: '明确自审',
      reviewMode: 'self',
    }),
  ).task
  const sPath = '/tasks/' + self.id
  const cs = good(await call(dot.token, sPath + '/claim', { version: self.version })).task
  const ss = good(await call(dot.token, sPath + '/submit', { version: cs.version, note: '自查' })).task
  const done = good(
    await call(dot.token, sPath + '/approve', { version: ss.version, note: '真实自查通过' }),
  ).task
  assert.equal(done.review.mode, 'self')
  assert.match(await invoke(dot.token, ['show', String(self.id)]), /明确自审/)
})

test('home admin and execution Agent CLI/API authoring default to effective scoped reviewer, foreign account does not', async () => {
  const ag = good(await call(owner, '/agents', { id: 'default-home', name: 'Home default fixture' }))
  const outsider = good(
    await call(owner, '/accounts', { id: 'default-foreign', name: 'Foreign default fixture' }),
  )
  const review = good(await call(owner, '/agents')).actors.find(a => a.id === 'dot-review')
  assert.equal(review.role, 'reviewer')
  const invoke = async (token, args) => {
    let output
    await cli(args, () => token, 'relay', {
      write: v => {
        output = v
      },
      send: async (auth, path, body, key) =>
        good(await call(auth, path, body, key ? { 'Idempotency-Key': key } : {})),
    })
    return JSON.parse(output).task
  }
  const args = [
    'create',
    '--title',
    '默认审核 API',
    '--goal',
    '验证默认',
    '--constraints',
    '隔离',
    '--acceptance',
    '可复核',
    '--json',
  ]
  const mine = await invoke(ag.token, args)
  assert.deepEqual(mine.reviewPlan, { mode: 'independent', level: 'routine', to: 'dot-review' })
  const adminTask = good(await call(owner, '/tasks', { ...example, title: '管理员默认审核 API' })).task
  assert.equal(adminTask.reviewPlan.to, 'dot-review')
  assert.equal((await invoke(outsider.token, args)).reviewPlan.to, null)
  assert.equal((await invoke(ag.token, [...args, '--review-mode', 'public'])).reviewPlan.to, null)
  const p = '/tasks/' + mine.id
  const working = good(await call(ag.token, p + '/claim', { version: mine.version })).task
  assert.equal(
    (
      await invoke(ag.token, [
        'submit',
        String(mine.id),
        '--version',
        String(working.version),
        '--note',
        '实际验收证据',
        '--json',
      ])
    ).review.to,
    'dot-review',
  )
})
