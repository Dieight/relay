// Optional, isolated browser acceptance check. Build first; pass a Chromium/headless-shell executable.
// No production Relay config, token, account, browser profile, or database is used.
import assert from 'node:assert/strict'
import { randomBytes, createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { once } from 'node:events'
import { setTimeout as pause } from 'node:timers/promises'
import { build } from 'esbuild'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { WebSocket } from 'ws'

const chrome = process.env.RELAY_TEST_CHROME
assert.ok(chrome, 'Set RELAY_TEST_CHROME to a Chromium or headless-shell executable.')
const owner = 'rl_' + randomBytes(32).toString('hex')
const raw = '目标：归档工件\r\n边界条件：保留原件\r\n验收结果：双份可读'
const legacy = {
  id: 1,
  version: 1,
  stage: 'ready',
  owner: null,
  target: null,
  author: 'admin',
  title: '历史单',
  brief: raw,
  project: '示例',
  priority: 'normal',
  progress: 0,
  note: '',
  handoff: null,
  archived: false,
  createdAt: 1,
  updatedAt: 1,
}
const fixture = `import handler, {RelayBoard as Base} from './server/index.ts'; export default handler;
export class RelayBoard extends Base { constructor(ctx,env){ super(ctx,env); ctx.storage.sql.exec('INSERT OR IGNORE INTO tasks(id,stage,archived,updated,doc) VALUES(1,?,0,1,?)','ready',${JSON.stringify(JSON.stringify(legacy))}); }}`
const bundled = await build({
  stdin: { contents: fixture, resolveDir: process.cwd() },
  bundle: true,
  format: 'esm',
  write: false,
  platform: 'neutral',
  external: ['cloudflare:workers'],
})
const types = {
  '.js': 'text/javascript',
  '.html': 'text/html',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
}
const mf = new Miniflare(
  convertV4MiniflareOptions({
    host: '127.0.0.1',
    port: 0,
    name: 'schema-ui',
    modules: true,
    script: bundled.outputFiles[0].text,
    compatibilityDate: '2026-12-01',
    bindings: { OWNER_HASH: createHash('sha256').update(owner).digest('hex') },
    durableObjects: { BOARD: { className: 'RelayBoard', useSQLite: true } },
    serviceBindings: {
      ASSETS: async request => {
        const path = new URL(request.url).pathname
        const asset = path === '/' ? 'index.html' : path.slice(1)
        if (!/^(index\.html|relay\.svg|assets\/[\w.-]+)$/.test(asset))
          return new Response('', { status: 404 })
        try {
          return new Response(await readFile(join('dist', asset)), {
            headers: { 'Content-Type': types[extname(asset)] },
          })
        } catch {
          return new Response('', { status: 404 })
        }
      },
    },
  }),
)
const profileRoot = resolve('var', 'schema-ui-profiles')
await mkdir(profileRoot, { recursive: true })
const profile = await mkdtemp(join(profileRoot, 'chrome-'))
let child, ws
try {
  const origin = (await mf.ready).origin
  assert.equal(new URL(origin).hostname, '127.0.0.1')
  async function request(path, body) {
    const r = await fetch(origin + '/api/v1' + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + owner, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
    const data = await r.json()
    assert.equal(r.status, 200, JSON.stringify(data.error))
    return data
  }
  const { ticket } = await request('/tickets', {})
  child = spawn(
    chrome,
    [
      '--headless',
      '--user-data-dir=' + profile,
      '--no-first-run',
      '--disable-background-networking',
      '--disable-gpu',
      '--remote-debugging-port=0',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
  )
  const inspector = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('No Chromium debugger')), 12000)
    let log = ''
    child.stderr.on('data', buf => {
      log += buf.toString()
      const m = log.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+)\//)
      if (m) {
        clearTimeout(t)
        resolve(m[1].replace('ws:', 'http:'))
      }
    })
    child.once('error', e => {
      clearTimeout(t)
      reject(e)
    })
  })
  const pages = await (await fetch(inspector + '/json/list')).json()
  const page = pages.find(p => p.type === 'page')
  assert.ok(page)
  ws = new WebSocket(page.webSocketDebuggerUrl)
  await once(ws, 'open')
  let seq = 0
  const pending = new Map()
  ws.on('message', buf => {
    const d = JSON.parse(buf)
    if (pending.has(d.id)) {
      const [resolve, reject] = pending.get(d.id)
      pending.delete(d.id)
      d.error ? reject(new Error(d.error.message)) : resolve(d.result)
    }
  })
  function cdp(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, [resolve, reject])
      ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async function js(expression) {
    const r = await cdp('Runtime.evaluate', {
      expression,
      returnByValue: true,
      userGesture: true,
      awaitPromise: true,
    })
    if (r.exceptionDetails)
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    return r.result.value
  }
  async function until(expression) {
    for (let n = 0; n < 100; n++) {
      const ok = await js(expression)
      if (ok) return ok
      await pause(100)
    }
    throw Error('UI timed out: ' + expression + ' / ' + (await js('document.body.innerText')).slice(0, 400))
  }
  const selector = s => 'document.querySelector(' + JSON.stringify(s) + ')'
  async function click(s) {
    await until(selector(s) + ' !== null')
    await js(selector(s) + '.click()')
  }
  const value = async (name, text) =>
    js('document.querySelector("dialog.modal [name=' + name + ']").value=' + JSON.stringify(text))
  const input = name => 'dialog.modal [name=' + name + ']'
  async function nav(url) {
    await cdp('Page.navigate', { url })
  }
  async function size(width) {
    await cdp('Emulation.setDeviceMetricsOverride', {
      width,
      height: 850,
      deviceScaleFactor: 1,
      mobile: width < 600,
    })
  }
  async function locate(id) {
    await click('button[aria-label^="查看任务 #' + id + ' "]')
    await until(selector('dialog.drawer h1') + ' !== null')
  }
  async function edit() {
    await until(
      'Array.from(document.querySelectorAll("dialog.drawer button")).some(b=>b.textContent.trim()==="编辑")',
    )
    await js(
      'Array.from(document.querySelectorAll("dialog.drawer button")).find(b=>b.textContent.trim()==="编辑").click()',
    )
    await until(selector(input('title')) + ' !== null')
  }
  async function submitted() {
    await click('dialog.modal .modal-footer button.primary')
    await until('!document.querySelector("dialog.modal[open]")')
  }
  async function closeDetail() {
    await click('dialog.drawer [title="关闭任务详情"]')
    await until('!document.querySelector("dialog.drawer[open]")')
  }
  await size(1280)
  await nav(origin + '/#ticket=' + ticket)
  await click('[title="新建任务 (N)"]')
  for (const k of ['goal', 'constraints', 'acceptance']) assert.ok(await js(selector(input(k)) + '.required'))
  assert.equal(await js(selector(input('fullPrompt')) + '.value'), '')
  await value('title', '三段式实测')
  await value('goal', '只验证站点')
  await value('constraints', '仅本地')
  await click('dialog.modal .modal-footer button.primary')
  assert.equal(await js(selector(input('acceptance')) + '.validity.valueMissing'), true)
  assert.equal((await request('/tasks')).tasks.length, 1)
  await value('acceptance', '三项各自呈现')
  await submitted()
  await until('document.querySelector("dialog.drawer h1")?.textContent==="三段式实测"')
  const three = await js(
    'Array.from(document.querySelectorAll(".drawer .task-description strong"),e=>e.textContent)',
  )
  assert.deepEqual(three, ['目标', '边界条件', '验收结果'])
  const created = (await request('/tasks/2')).task
  assert.equal(created.fullPrompt, '')
  console.log(
    'Desktop: required-field rejection produced no record; create and detail show exactly three sections.',
  )
  await closeDetail()
  const exact = '  原文\r\n    保留缩进\n'
  await request('/tasks/2/edit', { version: created.version, fullPrompt: exact })
  await locate(2)
  await until('document.querySelector("dialog.drawer .task-description pre")!==null')
  await edit()
  await value('goal', '改了目标')
  await submitted()
  await until('document.querySelector("dialog.drawer .task-description")?.textContent.includes("改了目标")')
  assert.equal((await request('/tasks/2')).task.fullPrompt, exact)
  await closeDetail()
  await size(390)
  await locate(1)
  assert.ok((await js('document.querySelector(".drawer .task-description").innerText')).includes('旧版描述'))
  await edit()
  assert.equal(await js(selector(input('goal')) + '===null'), true)
  await click('label.description-migrate input')
  assert.deepEqual(
    await js(
      '["goal","constraints","acceptance"].map(k=>document.querySelector("dialog.modal [name="+k+"]").value)',
    ),
    ['归档工件', '保留原件', '双份可读'],
  )
  assert.equal(await js(selector(input('fullPrompt')) + '.value'), '')
  assert.ok(
    await js('document.querySelector("dialog.modal").getBoundingClientRect().width<=window.innerWidth+1'),
  )
  await submitted()
  await until('document.querySelector(".drawer .desc-legacy summary")?.textContent==="旧版描述原文"')
  const migrated = (await request('/tasks/1')).task
  assert.equal(migrated.legacyBrief, raw)
  assert.equal(migrated.goal, '归档工件')
  assert.equal(migrated.fullPrompt, '')
  console.log(
    'Desktop partial edit preserved CRLF and indentation. 390px phone: legacy migration was opt-in, prefilled only explicit sections, retained exact original and left prompt empty.',
  )
} finally {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ id: 999999, method: 'Browser.close' }))
    ws.close()
  }
  if (child && child.exitCode === null) {
    await Promise.race([once(child, 'exit').catch(() => {}), pause(1000)])
    if (child.exitCode === null) child.kill()
  }
  await mf.dispose()
  // Delete only this run's own disposable directory, never an existing/default browser profile.
  if (dirname(profile) === profileRoot && /^chrome-[A-Za-z0-9]{6}$/.test(basename(profile))) {
    await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
  }
}
