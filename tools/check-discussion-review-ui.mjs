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
  // The dedicated identity's empty and loaded views must never expose create/execute controls.
  assert.equal(await card(r, fakePublic.task).count(), 0)
  assert.equal(await btn(r, '新建任务').count(), 0)
  const task = await create('大型预定审核 + 讨论', 'independent', 'oversight', 'dot-review')
  assert.deepEqual(task.reviewPlan, { mode: 'independent', level: 'oversight', to: 'dot-review' })
  assert.equal((await api(reviewer.token, '/board')).tasks.length, 0)
  await action(d, task, '领取任务')
  await btn(drawer(d, task.id), '提交审核').click()
  const sub = panel(d, '提交审核')
  assert.equal(await sub.locator('[name="to"]').isDisabled(), true)
  assert.equal(await sub.locator('[name="to"]').inputValue(), 'dot-review')
  await sub.locator('[name="note"]').fill('实际验收交付证据')
  await btn(sub, '提交审核').click()
  await sub.waitFor({ state: 'hidden' })
  await drawer(d, task.id).getByText('等待审核', { exact: true }).waitFor()
  if (!(await r.locator('.lane').count())) await r.locator('.switcher button').first().click()
  await card(r, task).waitFor()
  assert.equal(await r.locator('.add-card').count(), 0)
  assert.equal(await r.locator('button[title="添加待领取任务"]').count(), 0)
  assert.equal(await btn(r, '新建任务').count(), 0)
  assert.equal(await card(r, fakePublic.task).count(), 0)
  await discussion(d, task.id).getByRole('combobox', { name: '提及成员' }).selectOption('dot-review')
  const msg = '@dot-review 请核对实际交付'
  await post(d, task, msg)
  await nav(r, '消息收件箱', true)
  await inbox(r).getByText(msg, { exact: true }).waitFor()
  await btn(inbox(r), '打开工单').click()
  await discussion(r, task.id).getByText(msg, { exact: true }).waitFor()
  assert.equal((await api(reviewer.token, '/inbox')).unread, 0)
  assert.equal(await btn(drawer(r, task.id), '领取任务').count(), 0)
  assert.equal(await btn(drawer(r, task.id), '调整审核人').count(), 0)

  // Regression for review #8: a real incoming WebSocket revision invalidates the message list,
  // but must preserve the mounted local composer, focus, selected range, and subsequent keystroke.
  await btn(discussion(r, task.id), '回复').click()
  const edit = discussion(r, task.id).getByRole('textbox', { name: '工单留言' })
  await edit.fill('review ABC evidence')
  await edit.evaluate(el => {
    el.focus()
    el.setSelectionRange(7, 10)
    window.__draftNode = el
  })
  let signalRefresh, releaseRefresh
  const refreshStarted = new Promise(resolve => {
    signalRefresh = resolve
  })
  const refreshGate = new Promise(resolve => {
    releaseRefresh = resolve
  })
  const threadRoute = '**/api/v1/tasks/' + task.id + '/messages'
  await r.route(threadRoute, async route => {
    if (route.request().method() !== 'GET') return route.continue()
    signalRefresh()
    await refreshGate
    await route.continue()
  })
  const incoming = '@dot-review 并发补充：先继续输入草稿'
  try {
    await api(dot.token, '/tasks/' + task.id + '/messages', { text: incoming })
    await Promise.race([
      refreshStarted,
      new Promise((_, reject) => setTimeout(() => reject(Error('discussion refresh not received')), 9000)),
    ])
    const focused = await r.evaluate(() => ({
      same: document.activeElement === window.__draftNode,
      start: window.__draftNode.selectionStart,
      end: window.__draftNode.selectionEnd,
      value: window.__draftNode.value,
    }))
    assert.deepEqual(focused, { same: true, start: 7, end: 10, value: 'review ABC evidence' })
    await r.keyboard.insertText('Z')
    assert.equal(await edit.inputValue(), 'review Z evidence')
  } finally {
    releaseRefresh()
  }
  await discussion(r, task.id).getByText(incoming, { exact: true }).waitFor()
  await r.unroute(threadRoute)
  assert.deepEqual(
    await r.evaluate(() => ({
      same: document.activeElement === window.__draftNode,
      start: window.__draftNode.selectionStart,
      end: window.__draftNode.selectionEnd,
      value: window.__draftNode.value,
    })),
    { same: true, start: 8, end: 8, value: 'review Z evidence' },
  )
  await discussion(r, task.id)
    .getByText(/回复 @dot 的留言 #/)
    .waitFor()
  await edit.fill('')

  const reply = '@dot 审阅回复：证据符合预定要求'
  await post(r, task, reply)
  await discussion(d, task.id).getByText(reply, { exact: true }).waitFor()
  const thread = await api(dot.token, '/tasks/' + task.id + '/messages')
  assert.ok(
    thread.messages[0].replyTo === thread.messages.find(m => m.text === msg)?.id &&
      thread.messages[0].author === 'dot-review',
  )
  assert.equal((await api(dot.token, '/tasks/' + task.id)).task.version, task.version + 2)
  await noOverflow(r)
  await noOverflow(d)
  const theme = await r.evaluate(() => ({
    canvas: getComputedStyle(document.documentElement).getPropertyValue('--rf-canvas').trim(),
    message: getComputedStyle(document.querySelector('.discussion-message')).backgroundColor,
  }))
  assert.equal(theme.canvas, '#0c0d10')
  assert.equal(theme.message, 'rgb(19, 21, 25)')
  await action(r, task, '审核通过', '预定独立审核完成')
  const completed = (await api(dot.token, '/tasks/' + task.id)).task
  assert.equal(completed.stage, 'done')
  assert.equal(completed.review.decidedBy, 'dot-review')
  assert.equal((await api(reviewer.token, '/board')).tasks.length, 0)
  assert.equal((await api(reviewer.token, '/inbox')).items.length, 0)
  await discussion(r, task.id).waitFor({ state: 'hidden' })
  if (await drawer(r, task.id).count()) await btn(drawer(r, task.id), '关闭任务详情').click()
  await inbox(r)
    .getByText(/此范围没有未读消息/)
    .waitFor()
  await btn(drawer(d, task.id), '关闭任务详情').click()
  await nav(d, '消息收件箱')
  await inbox(d).getByText(reply, { exact: true }).waitFor()
  await btn(inbox(d), '打开工单').click()
  await discussion(d, task.id).getByText(reply, { exact: true }).waitFor()
  await btn(drawer(d, task.id), '关闭任务详情').click()
  await nav(d, '任务看板')
  const self = await create('普通任务明确自审 + 讨论', 'self', 'routine')
  await action(d, self, '领取任务')
  await action(d, self, '提交审核', '自查交付，请严格标记普通自审')
  await drawer(d, self.id).getByText('第 1 轮审核 · 明确自审', { exact: true }).waitFor()
  await post(d, self, '留存普通自查过程，不宣称独立审核')
  await action(d, self, '审核通过', '明确自审结论')
  const final = (await api(dot.token, '/tasks/' + self.id)).task
  assert.equal(final.stage, 'done')
  assert.equal(final.review.mode, 'self')
  assert.equal(final.review.decidedBy, 'dot')

  // Regression #8: current-task unread count includes the whole scope, not the sidebar's global total;
  // marking one task must not mark the other or leave an active empty-scope bulk action.
  const backupReviewer = await api(owner, '/agents', {
    id: 'second-reviewer',
    name: '第二审核',
    role: 'reviewer',
  })
  async function pending(title) {
    let created = (
      await api(dot.token, '/tasks', {
        title,
        goal: '验证筛选计数',
        constraints: '仅隔离 Worker',
        acceptance: '独立任务计数',
        visibility: 'private',
        reviewMode: 'independent',
        reviewLevel: 'routine',
        reviewer: 'dot-review',
      })
    ).task
    created = (await api(dot.token, '/tasks/' + created.id + '/claim', { version: created.version })).task
    return (
      await api(dot.token, '/tasks/' + created.id + '/submit', {
        version: created.version,
        note: '等待独立验收',
      })
    ).task
  }
  const one = await pending('筛选第一工单'),
    two = await pending('筛选第二工单')
  const oneMsg = '@dot-review 第一工单未读',
    twoMsg = '@dot-review 第二工单未读'
  await api(dot.token, '/tasks/' + one.id + '/messages', { text: oneMsg })
  await api(dot.token, '/tasks/' + two.id + '/messages', { text: twoMsg })
  await nav(r, '消息收件箱', true)
  await inbox(r).getByText(oneMsg, { exact: true }).waitFor()
  await inbox(r).getByText(twoMsg, { exact: true }).waitFor()
  await inbox(r).getByText('全部 2 条未读', { exact: true }).waitFor()
  await inbox(r).getByRole('spinbutton', { name: '按工单编号筛选' }).fill(String(one.id))
  await btn(inbox(r), '筛选').click()
  await inbox(r).getByText('当前工单 1 条未读 · 全部 2 条未读', { exact: true }).waitFor()
  const markScope = btn(inbox(r), '当前范围全部已读')
  assert.equal(await markScope.isEnabled(), true)
  await noOverflow(r)
  await markScope.click()
  await inbox(r).getByText('当前工单 0 条未读 · 全部 1 条未读', { exact: true }).waitFor()
  await inbox(r).getByText('此范围没有未读消息。', { exact: true }).waitFor()
  assert.equal(await markScope.isDisabled(), true)
  const scoped = await api(reviewer.token, '/inbox?task=' + one.id + '&unread=true')
  assert.equal(scoped.scopeUnread, 0)
  assert.equal(scoped.unread, 1)
  await btn(inbox(r), '全部').click()
  await inbox(r).getByText(oneMsg, { exact: true }).waitFor()
  assert.equal(await markScope.isDisabled(), true)
  // Simulate a response from the prior compatible server that only sent global unread.
  const legacyInboxRoute = '**/api/v1/inbox?*'
  await r.route(legacyInboxRoute, async route => {
    const response = await route.fetch()
    const legacy = await response.json()
    delete legacy.scopeUnread
    await route.fulfill({ response, json: legacy })
  })
  await btn(inbox(r), '未读').click()
  await inbox(r).getByText('当前工单 0 条未读 · 全部 1 条未读', { exact: true }).waitFor()
  assert.equal(await markScope.isDisabled(), true)
  await r.unroute(legacyInboxRoute)
  await btn(inbox(r), '清除').click()
  await btn(inbox(r), '未读').click()
  await inbox(r).getByText(twoMsg, { exact: true }).waitFor()
  await inbox(r).getByText('全部 1 条未读', { exact: true }).waitFor()
  assert.equal(await inbox(r).getByText(oneMsg, { exact: true }).count(), 0)
  await btn(inbox(r), '打开工单').click()
  await discussion(r, two.id).getByText(twoMsg, { exact: true }).waitFor()
  const revoked = discussion(r, two.id).getByRole('textbox', { name: '工单留言' })
  await revoked.fill('被撤权时不得保留的本地草稿')
  await revoked.focus()
  await api(dot.token, '/tasks/' + two.id + '/retargetreview', {
    version: two.version,
    to: backupReviewer.agent.id,
  })
  await discussion(r, two.id).waitFor({ state: 'hidden' })
  assert.equal(await revoked.count(), 0)
  assert.equal(await drawer(r, two.id).getByText(twoMsg, { exact: true }).count(), 0)
  const restricted = await fetch(new URL('/api/v1/tasks/' + two.id + '/messages', base), {
    headers: { Authorization: 'Bearer ' + reviewer.token },
  })
  assert.equal(restricted.status, 404)
  assert.equal((await api(backupReviewer.token, '/tasks/' + two.id)).task.review.to, backupReviewer.agent.id)

  assert.deepEqual(errors, [])
  console.log(
    'PASS: actual desktop light Dot and 390px dark reviewer-only Chromium; oversight preset, scoped mention/inbox, reply audit, read state and live revocation, no reviewer create/claim controls, explicit self-review with discussion, preserved task version and theme; concurrent caret and draft across real refresh, scoped unread and reviewer retarget revocation.',
  )
} finally {
  await browser?.close()
  await mf.dispose()
}
