// Actual browser discussion/inbox over a disposable local Worker and SQLite. Never contacts production.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve, relative, extname, isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'

const { chromium } = await import(
  process.env.RELAY_PLAYWRIGHT ? pathToFileURL(resolve(process.env.RELAY_PLAYWRIGHT)).href : 'playwright-core'
)
const owner = 'rl_' + randomBytes(32).toString('hex')
const dist = resolve('dist')
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
}
const built = await build({
  entryPoints: ['server/index.ts'],
  bundle: true,
  format: 'esm',
  write: false,
  platform: 'neutral',
  external: ['cloudflare:workers'],
})
const mf = new Miniflare(
  convertV4MiniflareOptions({
    host: '127.0.0.1',
    port: 0,
    name: 'discussion-ui-smoke',
    modules: true,
    script: built.outputFiles[0].text,
    compatibilityDate: '2026-12-01',
    bindings: { OWNER_HASH: createHash('sha256').update(owner).digest('hex') },
    durableObjects: { BOARD: { className: 'RelayBoard', useSQLite: true } },
    serviceBindings: {
      ASSETS: async req => {
        const path = new URL(req.url).pathname
        const candidate = resolve(dist, '.' + (path === '/' ? '/index.html' : path)),
          rel = relative(dist, candidate)
        if (!rel || isAbsolute(rel) || rel.startsWith('..')) return new Response(null, { status: 404 })
        try {
          return new Response(await readFile(candidate), {
            headers: { 'Content-Type': types[extname(candidate)] || 'application/octet-stream' },
          })
        } catch {
          return new Response(null, { status: 404 })
        }
      },
    },
  }),
)
let browser
try {
  const base = await mf.ready
  assert.ok(['localhost', '127.0.0.1'].includes(base.hostname))
  async function api(token, path, body) {
    const res = await fetch(new URL('/api/v1' + path, base), {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
    const data = await res.json()
    assert.equal(res.status, 200, JSON.stringify(data.error))
    return data
  }
  const errors = []
  browser = await chromium.launch({ headless: true })
  async function signIn(token, colorScheme) {
    const ctx = await browser.newContext({ viewport: { width: 1376, height: 900 }, colorScheme })
    const page = await ctx.newPage()
    page.setDefaultTimeout(12000)
    page.on('pageerror', e => errors.push(e.message))
    const { ticket } = await api(token, '/tickets', {})
    await page.goto(new URL('/#ticket=' + ticket, base).href)
    await page.getByRole('heading', { name: '任务看板', exact: true }).waitFor()
    return page
  }
  const sender = await api(owner, '/agents', { id: 'msg-sender', name: '留言测试者' })
  const receiver = await api(owner, '/agents', { id: 'msg-peer', name: '讨论接收者' })
  const outsider = await api(owner, '/accounts', { id: 'outside', name: '外部测试用户' })
  const { task } = await api(sender.token, '/tasks', {
    title: '工单讨论真实浏览器验收',
    goal: '验证讨论和收件箱',
    constraints: '只用本地隔离数据',
    acceptance: '回复提及、已读、权限与状态独立',
    visibility: 'private',
    to: receiver.agent.id,
    reviewMode: 'public',
    reviewLevel: 'routine',
  })
  const c = await signIn(sender.token, 'light'),
    a = await signIn(receiver.token, 'dark'),
    o = await signIn(outsider.token, 'dark')
  const btn = (p, name) => p.getByRole('button', { name, exact: true })
  const drawer = p => p.getByRole('dialog', { name: '任务详情 #' + task.id, exact: true })
  const card = p => p.getByRole('button', { name: '查看任务 #' + task.id + ' ' + task.title, exact: true })
  const discussion = p => drawer(p).getByRole('region', { name: '工单讨论' })
  const inbox = p => p.getByRole('region', { name: '个人消息收件箱' })
  const gotoInbox = async p => {
    await p
      .getByRole('button', { name: /消息收件箱/ })
      .first()
      .click()
    await p.getByRole('heading', { name: '我的消息收件箱', exact: true }).waitFor()
  }
  const gotoBoard = async p => {
    await btn(p, '任务看板').first().click()
    await p.getByRole('heading', { name: '任务看板', exact: true }).waitFor()
  }
  const close = async p => btn(drawer(p), '关闭任务详情').click()
  const show = async p => {
    await card(p).click()
    await discussion(p).getByRole('heading', { name: '工单讨论', exact: true }).waitFor()
  }
  async function post(p, text) {
    const box = discussion(p).getByRole('textbox', { name: '工单留言' })
    await box.fill(text)
    await btn(discussion(p), '发送留言').click()
    await discussion(p).getByText(text, { exact: true }).waitFor()
  }
  await show(c)
  await discussion(c).getByRole('combobox', { name: '提及成员' }).selectOption(receiver.agent.id)
  assert.ok(
    (await discussion(c).getByRole('textbox', { name: '工单留言' }).inputValue()).includes('@msg-peer'),
  )
  const first = '@msg-peer 请独立复查第一份记录'
  await post(c, first)
  assert.equal((await api(sender.token, '/tasks/' + task.id)).task.version, task.version)
  assert.equal((await api(sender.token, '/tasks/' + task.id)).task.stage, 'ready')
  assert.equal(await card(o).count(), 0)
  await gotoInbox(a)
  await inbox(a).getByText(first, { exact: true }).waitFor()
  assert.equal((await api(receiver.token, '/inbox')).unread, 1)
  await btn(inbox(a), '打开工单').click()
  await discussion(a).getByText(first, { exact: true }).waitFor()
  assert.equal((await api(receiver.token, '/inbox')).unread, 0)
  const initial = (await api(sender.token, '/tasks/' + task.id + '/messages')).messages[0]
  await discussion(a).getByRole('button', { name: '回复', exact: true }).click()
  const second = '已经核对实际记录，可以继续'
  await post(a, second)
  const latest = (await api(sender.token, '/tasks/' + task.id + '/messages')).messages[0]
  assert.equal(latest.replyTo, initial.id)
  assert.equal(latest.author, receiver.agent.id)
  await discussion(c).getByText(second, { exact: true }).waitFor()
  const theme = async p =>
    p.evaluate(() => ({
      canvas: getComputedStyle(document.documentElement).getPropertyValue('--rf-canvas').trim(),
      message: getComputedStyle(document.querySelector('.discussion-message')).backgroundColor,
    }))
  const light = await theme(c),
    dark = await theme(a)
  if (light.canvas && dark.canvas) {
    assert.notEqual(light.canvas, dark.canvas, 'new production theme switches')
    assert.notEqual(light.message, dark.message, 'discussion consumes light/dark semantic surfaces')
  }
  await close(c)
  await gotoInbox(c)
  await inbox(c).getByText(second, { exact: true }).waitFor()
  await btn(inbox(c), '标为已读').click()
  await inbox(c).getByText('此范围没有未读消息。', { exact: true }).waitFor()
  assert.equal((await api(sender.token, '/inbox')).unread, 0)
  await gotoBoard(c)
  await show(c)
  async function toggle(p, value) {
    await btn(drawer(p), '切换可见性').click()
    const form = p.getByRole('dialog', { name: '切换任务可见性', exact: true })
    await form.locator('[name=visibility]').selectOption(value)
    await btn(form, '切换任务可见性').click()
    await form.waitFor({ state: 'hidden' })
  }
  await toggle(c, 'public')
  await card(o).waitFor()
  await show(o)
  await discussion(o).getByText('还没有留言。', { exact: false }).waitFor()
  assert.equal(await discussion(o).getByText(first, { exact: true }).count(), 0)
  await btn(discussion(o), '关注讨论').click()
  await btn(discussion(o), '取消关注').waitFor()
  const third = '公开之后新增的共享信息'
  await post(c, third)
  await discussion(o).getByText(third, { exact: true }).waitFor()
  await close(o)
  await gotoInbox(o)
  await inbox(o).getByText(third, { exact: true }).waitFor()
  assert.equal((await api(outsider.token, '/inbox')).items[0].reason, 'follow')
  await btn(inbox(o), '当前范围全部已读').click()
  await inbox(o).getByText('此范围没有未读消息。', { exact: true }).waitFor()
  await gotoBoard(o)
  await show(o)
  await toggle(c, 'private')
  await drawer(o).getByText('任务不存在', { exact: false }).waitFor()
  assert.equal(await drawer(o).getByText(third, { exact: true }).count(), 0)
  assert.equal((await api(outsider.token, '/inbox')).items.length, 0)
  assert.equal((await api(sender.token, '/tasks/' + task.id)).task.version, task.version + 2)
  assert.deepEqual(errors, [])
  console.log(
    'PASS: 3 independent browser sessions; real mention/reply, unread/read, follow, public/private revocation, no task version bump for conversation; ' +
      (light.canvas && dark.canvas
        ? 'production light/dark tokens checked.'
        : 'legacy-theme fallback checked.'),
  )
} finally {
  await browser?.close()
  await mf.dispose()
}
