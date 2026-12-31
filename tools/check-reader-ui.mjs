import assert from 'node:assert/strict'
import { fixture, random } from '../test/wake-fixture.mjs'
import { readFile, mkdir } from 'node:fs/promises'
import { resolve, relative, isAbsolute, extname } from 'node:path'
import { pathToFileURL } from 'node:url'
const { chromium } = await import(
  process.env.RELAY_PLAYWRIGHT ? pathToFileURL(resolve(process.env.RELAY_PLAYWRIGHT)).href : 'playwright-core'
)
const dist = resolve('dist')
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
}
const f = await fixture(async req => {
  const pathname = new URL(req.url).pathname
  const file = resolve(dist, '.' + (pathname === '/' ? '/index.html' : pathname)),
    rel = relative(dist, file)
  if (!rel || isAbsolute(rel) || rel.startsWith('..')) return new Response(null, { status: 404 })
  try {
    return new Response(await readFile(file), {
      headers: { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' },
    })
  } catch {
    return new Response(null, { status: 404 })
  }
})
const browser = await chromium.launch({
  headless: true,
  ...(process.env.RELAY_TEST_CHROME ? { executablePath: process.env.RELAY_TEST_CHROME } : {}),
})
const dir = process.env.RELAY_READER_SHOTS
const errors = []
const writes = []
async function shot(page, name) {
  if (!dir) return
  await mkdir(dir, { recursive: true })
  await page.mouse.move(1, 1)
  await page.evaluate(() => document.fonts.ready)
  await page.screenshot({ path: resolve(dir, name + '.png'), animations: 'disabled' })
}
async function login(actor, width, height, colorScheme = 'light') {
  const context = await browser.newContext({ viewport: { width, height }, colorScheme, locale: 'zh-CN' })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  page.on('pageerror', e => errors.push(e.message))
  const { ticket } = await f.call(actor, '/tickets', {})
  await page.goto(new URL('/#ticket=' + ticket, await f.mf.ready).href)
  await page.getByRole('heading', { name: '任务看板', exact: true }).waitFor()
  page.on('request', r => {
    if (r.method() !== 'GET') writes.push(r.method() + ' ' + new URL(r.url()).pathname)
  })
  return page
}
async function fits(page) {
  const bad = await page.evaluate(() => {
    const nodes = [
      document.documentElement,
      ...document.querySelectorAll(
        '.rd-scroll, .rd-toolbar, .rd-article,.rd-prose,.rd-prose pre,.rd-picker, .rd-byline,.rd-shelf,.drawer-scroll',
      ),
    ]
    return nodes
      .filter(n => n.clientWidth && n.scrollWidth > n.clientWidth + 1)
      .map(n => [n.className, n.clientWidth, n.scrollWidth])
  })
  assert.deepEqual(bad, [])
}
async function select(page, chapter) {
  if (await page.locator('.rd-picker').isVisible()) await page.getByLabel('阅读章节').selectOption(chapter)
  else await page.locator('.rd-toc a[href$="/' + chapter + '"]').click()
  await page.waitForURL('**/' + chapter)
  await page.locator('.rd-headline').waitFor()
}
try {
  const title = '示例应用 · 跨设备专注同步与状态恢复'
  const task = await f.active('codex', {
    title,
    project: '示例应用',
    reviewer: 'agy',
    goal: '在手机上开启专注，平板自动跟上。关掉应用后，回来仍然能看到同一轮进度。',
    constraints: '仅查看时保留原设备的控制权。网络中断后，重新核对最新状态。',
    acceptance: '两台设备显示同一个开始时间。完成后只结算一次，断线重连不会恢复已结束的专注。',
    fullPrompt:
      '<img src=x onerror=alert(1)> 不应执行。' +
      'x'.repeat(310) +
      '\n```text\n' +
      '0123456789abcdef'.repeat(60) +
      '\n```',
  })
  const route = '/tasks/' + task.id
  const feedback =
    '两台设备都能看到同一轮专注。切换应用、断网再重连，计时都没有从头开始。\n\n## 这次验证了什么\n1. 手机开始后，平板正确显示剩余时间。\n2. 同时点结束，只会生成一份记录。\n3. 离线结束再联网，旧状态不会覆盖新记录。\n\n复核使用了独立测试数据，详细结果已附在交付报告里。'
  const delivery =
    '首轮已完成全部核心流程。**最后一次验证**使用了两台设备。\n\n```sh\nnpm run test:smoke\n```\nC:\\工作区\\报告\\' +
    'word'.repeat(120)
  const { task: submitted } = await f.call('codex', route + '/submit', {
    version: task.version,
    note: delivery,
  })
  await f.call('agy', route + '/approve', { version: submitted.version, note: feedback })
  for (let n = 0; n < 51; n++)
    await f.call('codex', route + '/messages', { text: '补充材料第 ' + (n + 1) + ' 份' })
  await f.call('codex', route + '/messages', { text: '@admin 上线补充说明，正文仅限本工单。' })
  const scoped = await f.active('codex', { title: '范围与状态', reviewer: 'agy' })
  const { wake } = await f.call('codex', '/tasks/' + scoped.id + '/wakes', {
    to: 'agy',
    version: scoped.version,
    text: '问答样例',
  })
  const run = random()
  await f.call('agy-device', '/wake-device/' + wake.id + '/start', { run, sessionProtocol: 1 })
  await f.call('agy-device', '/wake-device/' + wake.id + '/finish', {
    run,
    ok: true,
    result: '收到回复，一切正常。',
  })
  const before = await f.call('admin', '/inbox?unread=true')
  const base = await f.mf.ready
  const link = key => new URL('/#read-' + task.id + '/' + key, base).href
  const desktop = await login('admin', 1440, 960)
  await desktop.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async value => (window.copied = value) },
    })
  })
  await desktop.getByRole('button', { name: '查看任务 #' + task.id + ' ' + title }).click()
  await desktop.getByLabel('工单留言', { exact: true }).fill('草稿应当保留')
  await desktop.locator('.read-launch').click()
  await desktop.locator('.rd-prose').first().waitFor()
  assert.equal(await desktop.locator('.rd-headline').innerText(), '验收通过')
  assert.equal(
    await desktop
      .locator('.rd-prose')
      .first()
      .evaluate(n => getComputedStyle(n).fontSize),
    '40px',
  )
  await shot(desktop, 'desktop')
  await fits(desktop)
  await desktop.locator('.rd-link').click()
  assert.equal(await desktop.evaluate(() => window.copied), link('review'))
  await desktop.locator('.rd-copy').click()
  assert.equal(await desktop.evaluate(() => window.copied), feedback)
  await desktop.goBack()
  await desktop.getByRole('dialog').waitFor()
  assert.equal(await desktop.getByLabel('工单留言', { exact: true }).inputValue(), '草稿应当保留')
  await desktop.locator('.drawer-scroll').evaluate(n => (n.scrollTop = 0))
  await shot(desktop, 'drawer')
  await desktop.getByText('大字看报告').click()
  await desktop.locator('.rd-prose strong').first().waitFor()
  assert((await desktop.locator('.rd-article').innerText()).includes('最后一次验证'))
  await fits(desktop)
  await select(desktop, 'summary')
  await desktop
    .locator('.rd-summary')
    .getByText(/上线补充说明/)
    .waitFor()
  assert.match(await desktop.locator('.rd-summary').innerText(), /验收通过[\s\S]+交付报告[\s\S]+最新留言/)
  await shot(desktop, 'summary')
  await desktop.locator('.rd-summary .rd-part').filter({ hasText: '最新留言' }).getByRole('link').click()
  await desktop
    .getByText(/上线补充说明/)
    .filter({ visible: true })
    .first()
    .waitFor()
  await desktop.getByText('加载更早的记录').click()
  await desktop.locator('.rd-entry').filter({ hasText: '补充材料第 1 份' }).waitFor()
  assert.equal(await desktop.locator('.rd-entry').count(), 52)
  const scroll = desktop.locator('.rd-scroll')
  await scroll.evaluate(n => (n.scrollTop = 650))
  const refreshed = desktop.waitForResponse(r => r.url().includes(route + '/messages?before='))
  await f.call('codex', '/tasks/' + scoped.id + '/messages', { text: '其他工单有新消息' })
  await desktop.evaluate(() => window.dispatchEvent(new Event('online')))
  await refreshed
  await desktop.locator('.rd-entry').filter({ hasText: '补充材料第 1 份' }).waitFor()
  assert.equal(await scroll.evaluate(n => n.scrollTop), 650)
  console.log('summary sources, reauthorized pages and reading position preserved')
  await select(desktop, 'guide')
  await shot(desktop, 'guide')
  await desktop.locator('.rd-guide summary').click()
  assert.match(await desktop.locator('.rd-guide pre').innerText(), /--from admin/)
  await fits(desktop)
  await desktop.getByRole('link', { name: '大字阅读目录' }).click()
  await desktop.locator('.rd-shelf-title').first().waitFor()
  await shot(desktop, 'index')
  await desktop.getByRole('searchbox').fill('示例应用')
  assert.equal(await desktop.locator('.rd-shelf a').count(), 1)
  await desktop.getByRole('searchbox').fill('找不到的项目')
  await desktop.getByText('没有匹配的工单。').waitFor()
  await desktop.getByRole('searchbox').fill('#00' + task.id)
  await desktop.getByLabel('包含更早与归档工单').check()
  await desktop.locator('.rd-library [role=status]').waitFor({ state: 'hidden' })
  assert.equal(await desktop.locator('.rd-shelf a').count(), 1)
  await desktop.locator('.rd-shelf a').click()
  await desktop.locator('.rd-headline').waitFor()
  await desktop.keyboard.press('Escape')
  await desktop.getByRole('dialog').waitFor()
  await desktop.goto(new URL('/#read-' + scoped.id + '/wakes', base).href)
  await desktop.locator('.rd-prose').filter({ hasText: '收到回复' }).waitFor()
  await desktop.context().close()
  console.log('desktop navigation, draft, received replies, long discussion, library and guide OK')

  const mobile = await login('admin', 375, 812)
  await mobile.goto(link('review'))
  await mobile.reload()
  await mobile.locator('.rd-prose').first().waitFor()
  assert.equal(
    await mobile
      .locator('.rd-prose')
      .first()
      .evaluate(n => getComputedStyle(n).fontSize),
    '32px',
  )
  await shot(mobile, 'phone')
  for (let i = 0; i < 6; i++) await mobile.getByLabel('放大字号', { exact: true }).click()
  assert.equal(
    await mobile
      .locator('.rd-prose')
      .first()
      .evaluate(n => getComputedStyle(n).fontSize),
    '64px',
  )
  await mobile.reload()
  await mobile.locator('.rd-prose').first().waitFor()
  assert.equal(
    await mobile
      .locator('.rd-prose')
      .first()
      .evaluate(n => getComputedStyle(n).fontSize),
    '64px',
  )
  await mobile.setViewportSize({ width: 320, height: 640 })
  for (const chapter of ['summary', 'plan', 'report', 'review', 'history', 'discussion', 'guide']) {
    await select(mobile, chapter)
    if (chapter === 'guide') await mobile.locator('.rd-guide summary').click()
    if (chapter === 'plan') {
      assert.equal(await mobile.locator('.rd-prose p').last().textContent(), task.fullPrompt)
      assert.equal(await mobile.locator('.rd-prose img').count(), 0)
    }
    if (chapter === 'report') await mobile.locator('.rd-prose pre').waitFor()
    await fits(mobile)
  }
  await mobile.getByLabel(/恢复默认字号/).click()
  await mobile.emulateMedia({ colorScheme: 'dark' })
  await mobile.setViewportSize({ width: 390, height: 844 })
  await select(mobile, 'plan')
  await shot(mobile, 'phone-dark')
  await mobile.getByRole('button', { name: '返回任务' }).click()
  await mobile.getByRole('dialog').waitFor()
  await fits(mobile)
  await shot(mobile, 'drawer-phone')
  await mobile.context().close()
  assert.deepEqual(await f.call('admin', '/inbox?unread=true'), before)
  console.log('mobile 320–390, sizes 32/64, dark, no markup execution and no inbox changes OK')

  const empty = await f.active('codex', { title: '新任务', reviewer: 'agy' })
  const auth = await browser.newPage({ viewport: { width: 820, height: 1000 }, locale: 'zh-CN' })
  auth.on('pageerror', e => errors.push(e.message))
  auth.setDefaultTimeout(8000)
  await auth.goto(link('summary'))
  await auth.locator('#login-key').fill((await f.call('codex', '/tickets', {})).ticket)
  await auth.locator('.enter').click()
  await auth.locator('.rd-summary .rd-part').first().waitFor()
  assert.equal(auth.url(), link('summary'))
  await fits(auth)
  const blank = new URL('/#read-' + empty.id, base).href
  await auth.goto(blank + '/review')
  await auth.getByText('当前没有可查看的这一章节。').waitFor()
  await auth.getByRole('button', { name: '阅读任务方案' }).click()
  await auth.locator('.rd-headline').filter({ hasText: '任务方案' }).waitFor()
  await auth.route('**/tasks/' + empty.id + '/messages', r => r.abort(), { times: 1 })
  await select(auth, 'discussion')
  await auth.locator('.reader [role=alert]').waitFor()
  await auth.getByRole('button', { name: '重新加载' }).click()
  await auth.getByText('这张工单还没有可查看的留言。').waitFor()
  await select(auth, 'wakes')
  await auth.getByText('还没有可查看的唤醒回执。').waitFor()
  await auth.goto(new URL('/#read/guide', base).href)
  await auth.locator('.rd-guide').waitFor()
  await auth.getByRole('button', { name: '阅读目录' }).click()
  await auth.locator('.rd-searchbar').waitFor()
  await auth.context().close()
  console.log(
    'after-login deep link, tablet, unavailable chapter, empty states, failed request retry and stable copy links OK',
  )

  const demo = await browser.newPage({ viewport: { width: 360, height: 720 } })
  demo.on('pageerror', e => errors.push(e.message))
  demo.on('request', r => {
    if (new URL(r.url()).pathname.startsWith('/api/')) writes.push('demo used API')
  })
  await demo.goto(new URL('/#demo/read', base).href)
  await demo.locator('.rd-shelf a').first().click()
  await select(demo, 'summary')
  await demo.locator('.rd-summary .rd-part').first().waitFor()
  await demo.reload()
  await demo.locator('.rd-summary .rd-part').first().waitFor()
  assert.equal(await demo.locator('.rd-link').count(), 0)
  await demo.context().close()
  console.log('offline demo reading in a separate namespace OK')

  const other = await login('outside', 1280, 800)
  await other.goto(link('review'))
  await other.getByRole('alert').waitFor()
  assert(!(await other.locator('body').innerText()).includes(title))
  const visible = await f.active('codex', { title: '临时可见的材料', visibility: 'public', reviewer: 'agy' })
  await other.goto(new URL('/#read-' + visible.id + '/plan', base).href)
  await other.locator('.rd-task-title').filter({ hasText: visible.title }).waitFor()
  await f.call('codex', '/tasks/' + visible.id + '/visibility', {
    version: visible.version,
    visibility: 'private',
  })
  await other.evaluate(() => window.dispatchEvent(new Event('online')))
  await other.locator('.reader [role=alert]').waitFor()
  assert(!(await other.locator('.reader').innerText()).includes(visible.title))
  await other.context().close()
  assert.deepEqual(errors, [])
  assert.deepEqual(writes, [])
  console.log('cross-account private deep links denied, no unexpected writes or page errors')
} finally {
  await browser.close()
  await f.mf.dispose()
}
