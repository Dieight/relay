// Cross-feature desk/mobile smoke against a disposable local Worker. No production.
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
    name: 'discussion-review-ui-smoke',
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
  const dot = await api(owner, '/agents', { id: 'dot', name: 'Dot' })
  const reviewer = await api(owner, '/agents', { id: 'dot-review', name: '独立审核', role: 'reviewer' })
  const fakePublic = await api(owner, '/tasks', {
    title: '其他公开任务',
    goal: '无关资料',
    constraints: '仅测试',
    acceptance: '审核专员不能看到',
    visibility: 'public',
    reviewMode: 'public',
    reviewLevel: 'routine',
  })
  browser = await chromium.launch({ headless: true })
  const errors = []
  async function signIn(token, mobile) {
    const ctx = await browser.newContext({
      viewport: { width: mobile ? 390 : 1440, height: mobile ? 844 : 960 },
      colorScheme: mobile ? 'dark' : 'light',
      isMobile: mobile,
      hasTouch: mobile,
      reducedMotion: 'reduce',
    })
    const page = await ctx.newPage()
    page.setDefaultTimeout(14000)
    page.on('pageerror', e => errors.push(e.message))
    const { ticket } = await api(token, '/tickets', {})
    await page.goto(new URL('/#ticket=' + ticket, base).href)
    await page.getByRole('heading', { name: '任务看板', exact: true }).waitFor()
    return page
  }
  const d = await signIn(dot.token, false),
    r = await signIn(reviewer.token, true)
  const btn = (x, name) => x.getByRole('button', { name, exact: true })
  const panel = (p, name) => p.getByRole('dialog', { name, exact: true })
  const drawer = (p, id) => panel(p, '任务详情 #' + id)
  const discussion = (p, id) => drawer(p, id).getByRole('region', { name: '工单讨论' })
  const inbox = p => p.getByRole('region', { name: '个人消息收件箱' })
  async function nav(p, name, mobile = false) {
    if (mobile) await btn(p, '打开导航').click()
    await p
      .locator('aside')
      .getByRole('button', { name: new RegExp(name) })
      .first()
      .click()
  }
  async function noOverflow(p) {
    const size = await p.evaluate(() => ({
      w: document.documentElement.scrollWidth,
      v: innerWidth,
      dialog: [...document.querySelectorAll('dialog[open]')].map(el => {
        const x = el.getBoundingClientRect()
        return [x.left, x.right]
      }),
    }))
    assert.ok(size.w <= size.v + 1, JSON.stringify(size))
    assert.ok(
      size.dialog.every(([a, b]) => a >= -1 && b <= size.v + 1),
      JSON.stringify(size),
    )
  }
  async function create(title, mode, level, reviewerId) {
    await d.locator('.top .primary').click()
    const form = panel(d, '新建任务')
    await form.locator('[name="title"]').fill(title)
    await form.locator('[name="goal"]').fill('验证讨论与审核的一体化流程')
    await form.locator('[name="constraints"]').fill('只用本地隔离测试数据')
    await form.locator('[name="acceptance"]').fill('独立权限或明确普通自审真实标记')
    if (await form.locator('details:has([name=reviewLevel]):not([open]) > summary').count())
      await form.locator('details:has([name=reviewLevel]):not([open]) > summary').click()
    if (level === 'oversight') await form.locator('[name="reviewLevel"]').selectOption(level)
    if (mode !== 'independent') await form.locator('[name="reviewMode"]').selectOption(mode)
    if (mode === 'independent' && reviewerId) await form.locator('[name="reviewer"]').selectOption(reviewerId)
    await btn(form, '新建任务').click()
    await form.waitFor({ state: 'hidden' })
    const tasks = await api(dot.token, '/tasks')
    const task = tasks.tasks.find(t => t.title === title)
    assert.ok(task)
    return task
  }
  async function action(p, t, name, note) {
    await btn(drawer(p, t.id), name).click()
    const form = panel(p, name)
    if (note !== undefined) await form.locator('[name="note"]').fill(note)
    await btn(form, name).click()
    await form.waitFor({ state: 'hidden' })
  }
  async function post(p, t, text) {
    const box = discussion(p, t.id).getByRole('textbox', { name: '工单留言' })
    await box.fill(text)
    await btn(discussion(p, t.id), '发送留言').click()
    await discussion(p, t.id).getByText(text, { exact: true }).waitFor()
  }
  function card(p, t) {
    return p.getByRole('button', { name: '查看任务 #' + t.id + ' ' + t.title, exact: true })
  }
  const t = await create('分页与并发回复', 'independent', 'routine', 'dot-review')
  await action(d, t, '领取任务')
  await btn(drawer(d, t.id), '提交审核').click()
  const sub = panel(d, '提交审核')
  await sub.locator('[name="note"]').fill('isolated fixture')
  await btn(sub, '提交审核').click()
  await sub.waitFor({ state: 'hidden' })
  const hist = []
  for (let i = 0; i < 51; i++)
    hist.push((await api(dot.token, '/tasks/' + t.id + '/messages', { text: '历史留言 ' + i })).message)
  if (!(await r.locator('.lane').count())) await r.locator('.switcher button').first().click()
  await card(r, t).click()
  const region = discussion(r, t.id)
  await btn(region, '加载更早的留言').click()
  const old = region.getByRole('article', { name: '留言 #' + hist[0].id, exact: true })
  await old.waitFor()
  await btn(old, '回复').click()
  const box = region.getByRole('textbox', { name: '工单留言' })
  const firstDraft = '回复老消息 ABC 具体问题'
  const start = firstDraft.indexOf('ABC')
  await box.fill(firstDraft)
  await box.evaluate((el, pos) => {
    el.focus()
    el.setSelectionRange(pos, pos + 3)
    window.__pagedDraft = el
  }, start)
  const replyTagBefore = await region.locator('.discussion-replying').innerText()
  const arrival = '异步到达的另一个留言'
  let signalOlder, releaseOlder
  const started = new Promise(resolve => {
    signalOlder = resolve
  })
  const gate = new Promise(resolve => {
    releaseOlder = resolve
  })
  const olderUrl = url =>
    url.pathname === '/api/v1/tasks/' + t.id + '/messages' && url.searchParams.has('before')
  await r.route(olderUrl, async route => {
    signalOlder()
    await gate
    await route.continue()
  })
  const state = () =>
    r.evaluate(() => ({
      same: document.activeElement === window.__pagedDraft,
      value: window.__pagedDraft.value,
      start: window.__pagedDraft.selectionStart,
      end: window.__pagedDraft.selectionEnd,
    }))
  try {
    await api(dot.token, '/tasks/' + t.id + '/messages', { text: arrival })
    await Promise.race([
      started,
      new Promise((_, reject) =>
        setTimeout(() => reject(Error('older authorization fetch did not start')), 9000),
      ),
    ])
    // Cached older rows and stale reply metadata must not leak while the new revision is checked.
    assert.equal(await old.count(), 0)
    await region.getByText('正在重新核对回复对象，草稿保留…', { exact: true }).waitFor()
    assert.equal(await btn(region, '发送留言').isDisabled(), true)
    assert.deepEqual(await state(), { same: true, value: firstDraft, start, end: start + 3 })
    await r.keyboard.insertText('Z')
    assert.equal(await box.inputValue(), '回复老消息 Z 具体问题')
  } finally {
    releaseOlder()
  }
  await region.getByText(arrival, { exact: true }).waitFor()
  await old.waitFor()
  await r.unroute(olderUrl)
  const replyTagAfter = await region.locator('.discussion-replying').innerText()
  assert.equal(replyTagAfter, replyTagBefore)
  assert.equal(await old.count(), 1)
  const draft = await box.inputValue()
  assert.deepEqual(await state(), { same: true, value: draft, start: start + 1, end: start + 1 })
  const nextArrival = '第二次并发更新不丢旧页'
  await api(dot.token, '/tasks/' + t.id + '/messages', { text: nextArrival })
  await region.getByText(nextArrival, { exact: true }).waitFor()
  await old.waitFor()
  assert.equal(await region.locator('.discussion-replying').innerText(), replyTagBefore)
  assert.deepEqual(await state(), { same: true, value: draft, start: start + 1, end: start + 1 })
  assert.equal(await region.getByRole('article', { name: /留言 #/ }).count(), 53)
  await noOverflow(r)
  await btn(region, '发送留言').click()
  await region.getByText(draft, { exact: true }).waitFor()
  const sent = (await api(dot.token, '/tasks/' + t.id + '/messages')).messages[0]
  assert.equal(sent.replyTo, hist[0].id)
  assert.equal(sent.text, draft)
  assert.equal(sent.author, 'dot-review')
  assert.equal(await region.locator('.discussion-replying').count(), 0)

  // A missing target must never turn a reply into an unthreaded comment. The real
  // Worker still backs every request; this one response filters the oldest row
  // from the freshly authorized client window to exercise the unavailable state.
  await old.waitFor()
  await btn(old, '回复').click()
  const staleDraft = '必须确认旧引用，不能静默发送'
  await box.fill(staleDraft)
  const missingUrl = url =>
    url.pathname === '/api/v1/tasks/' + t.id + '/messages' && url.searchParams.has('before')
  await r.route(missingUrl, async route => {
    const response = await route.fetch()
    const page = await response.json()
    page.messages = page.messages.filter(message => message.id !== hist[0].id)
    await route.fulfill({ response, json: page })
  })
  const changed = '重新核对时旧引用不可用'
  await api(dot.token, '/tasks/' + t.id + '/messages', { text: changed })
  await region.getByText(changed, { exact: true }).waitFor()
  await region
    .getByText('原留言当前不可读取；请重新选择回复对象，或明确取消回复后发送普通留言。', { exact: true })
    .waitFor()
  assert.equal(await box.inputValue(), staleDraft)
  assert.equal(await btn(region, '发送留言').isDisabled(), true)
  assert.equal(
    (await api(dot.token, '/tasks/' + t.id + '/messages')).messages.some(
      message => message.text === staleDraft,
    ),
    false,
  )
  await btn(region, '取消回复').click()
  assert.equal(await btn(region, '发送留言').isEnabled(), true)
  await box.fill('')
  await r.unroute(missingUrl)
  const restored = '恢复正常分页授权查询'
  await api(dot.token, '/tasks/' + t.id + '/messages', { text: restored })
  await region.getByText(restored, { exact: true }).waitFor()
  await old.waitFor()

  // A second old-page draft cannot survive actual assignment revocation.
  await old.waitFor()
  await btn(old, '回复').click()
  await box.fill('撤权时不发送这条旧页回复')
  await box.focus()
  const nextReviewer = await api(owner, '/agents', {
    id: 'next-reviewer',
    name: '第二审核',
    role: 'reviewer',
  })
  const actualTask = (await api(dot.token, '/tasks/' + t.id)).task
  await api(dot.token, '/tasks/' + t.id + '/retargetreview', {
    version: actualTask.version,
    to: nextReviewer.agent.id,
  })
  await region.waitFor({ state: 'hidden' })
  assert.equal(await box.count(), 0)
  assert.equal(await old.count(), 0)
  const forbidden = await fetch(
    new URL('/api/v1/tasks/' + t.id + '/messages?before=' + (hist[0].id + 1), base),
    { headers: { Authorization: 'Bearer ' + reviewer.token } },
  )
  assert.equal(forbidden.status, 404)
  assert.equal(
    (await api(nextReviewer.token, '/tasks/' + t.id + '/messages')).messages.find(
      message => message.id === sent.id,
    )?.replyTo,
    hist[0].id,
  )
  assert.deepEqual(errors, [])
  console.log(
    JSON.stringify(
      {
        replyTagBefore,
        replyTagAfter,
        draft,
        sentReplyTo: sent.replyTo,
        expectedReplyTo: hist[0].id,
        olderHistoryRowsAfterRefresh: 53,
        missingTargetBlockedUntilExplicitCancel: true,
        revokedAccess: forbidden.status,
        errors,
      },
      null,
      2,
    ),
  )
  console.log(
    'PASS: aged pagination reply retained and authorized; focus/caret survives two live revisions and delayed older page; actual reply relation and old-page revocation verified.',
  )
} finally {
  await browser?.close()
  await mf.dispose()
}
