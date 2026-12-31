import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import { reviewPreview } from './review-preview-fixture.mjs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mkdir } from 'node:fs/promises'
const { chromium } = await import(
  process.env.RELAY_PLAYWRIGHT ? pathToFileURL(resolve(process.env.RELAY_PLAYWRIGHT)).href : 'playwright-core'
)
const f = await reviewPreview()
const browser = await chromium.launch({
  headless: true,
  ...(process.env.RELAY_TEST_CHROME ? { executablePath: process.env.RELAY_TEST_CHROME } : {}),
})
const errors = [],
  shots = process.env.RELAY_REVIEW_SHOTS
const btn = (ctx, name) => ctx.getByRole('button', { name, exact: true })
async function login(actor, viewport, colorScheme = 'light') {
  const ctx = await browser.newContext({
    viewport,
    colorScheme,
    locale: 'zh-CN',
    ...(viewport.width < 500 ? { isMobile: true, hasTouch: true } : {}),
  })
  const page = await ctx.newPage()
  page.setDefaultTimeout(12000)
  page.on('pageerror', e => errors.push(e.message))
  await page.goto(new URL('/preview/' + actor, f.home).href)
  await page.getByRole('heading', { name: '任务看板', exact: true }).waitFor()
  return page
}
async function shot(page, name) {
  if (!shots) return
  await mkdir(shots, { recursive: true })
  await page.evaluate(() => document.fonts.ready)
  await page.screenshot({ path: resolve(shots, name + '.png'), animations: 'disabled' })
}
async function form(page, title) {
  const visibleDrawer = page.locator('dialog.drawer[open]')
  if (await visibleDrawer.count()) {
    await page.keyboard.press('Escape')
    await visibleDrawer.waitFor({ state: 'hidden' })
  }
  await btn(page, '新建任务').click()
  const m = page.getByRole('dialog', { name: '新建任务', exact: true })
  for (const [key, val] of Object.entries({
    title,
    goal: '修改指定的合成页面',
    constraints: '仅孤立工程',
    acceptance: '独立复核成功',
    project: '可信项目演示',
  }))
    await m.locator('[name="' + key + '"]').fill(val)
  await m.locator('[name=to]').selectOption('agy')
  await m
    .locator('details:has([name=reviewLevel]) > summary')
    .getByText(/独立复核/)
    .waitFor()
  assert.equal(await m.locator('[name=reviewer]').inputValue(), 'dot-review')
  assert.equal(await m.locator('[name=wfMethod]').inputValue(), 'none')
  return m
}
async function save(m, title) {
  await btn(m, '新建任务').click()
  await m.waitFor({ state: 'hidden' })
  const t = (await f.call('admin', '/tasks')).tasks.find(x => x.title === title)
  assert.ok(t)
  return t
}
async function open(page, t) {
  await page.getByRole('button', { name: '查看任务 #' + t.id + ' ' + t.title }).click()
  return page.getByRole('dialog', { name: '任务详情 #' + t.id, exact: true })
}
try {
  const admin = await login('admin', { width: 1366, height: 900 })
  const mobile = await login('admin', { width: 390, height: 844 }, 'dark')
  const agy = await login('agy', { width: 1366, height: 900 })
  let m = await form(admin, '一次设置 · 默认继续')
  await btn(m, '设为此项目默认：退回后继续').click()
  await m.getByText(/已默认自动继续/).waitFor()
  assert.equal(
    (await f.call('admin', '/continuation-defaults')).policies.find(p => p.project === '可信项目演示')
      .enabled,
    true,
  )
  await m.getByText(/已默认自动继续/).scrollIntoViewIfNeeded()
  await shot(admin, 'desktop-default-policy')
  const a = await save(m, '一次设置 · 默认继续')
  assert.ok(a.continuationDefault)
  assert.equal(a.continuationGrant, undefined)
  await agy.reload()
  await agy.getByRole('heading', { name: '任务看板', exact: true }).waitFor()
  const d = await open(agy, a)
  await btn(d, '领取任务').click()
  const cm = agy.getByRole('dialog', { name: '领取任务', exact: true })
  await btn(cm, '领取任务').click()
  await cm.waitFor({ state: 'hidden' })
  const claimed = (await f.call('agy', '/tasks/' + a.id)).task
  assert.equal(claimed.continuationGrant.remaining, 3)
  await d.getByText(/自动继续，剩余 3 次/).waitFor()
  await d.locator('.wake-heading').click()
  await d.getByText('先登记正在使用的原会话').waitFor()
  await d.getByText('先登记正在使用的原会话').scrollIntoViewIfNeeded()
  await shot(agy, 'desktop-register-once')
  await mobile.reload()
  await mobile.getByRole('heading', { name: '任务看板', exact: true }).waitFor()
  m = await form(mobile, '手机 · 同项目直接继承')
  await m.getByText(/已默认自动继续/).waitFor()
  assert.equal(await m.getByRole('button', { name: '设为此项目默认：退回后继续' }).count(), 0)
  await m.getByText(/已默认自动继续/).scrollIntoViewIfNeeded()
  await shot(mobile, 'mobile-inherited-default')
  const box = await m.locator('details:has([name=reviewLevel]) > summary').boundingBox()
  assert.ok(box.height >= 44)
  const b = await save(m, '手机 · 同项目直接继承')
  assert.ok(b.continuationDefault)
  m = await form(mobile, '手机 · 需要交互构建')
  await m.locator('details:has([name=executionMode]) > summary').click()
  await m.locator('[name=executionMode]').selectOption('interactive')
  await m.getByText('构建与测试计划（可选）', { exact: true }).click()
  await m.locator('[name=verificationPlan]').fill('仅本地项目，用户在原交互会话确认构建、实际测试与产物。')
  await m.getByText(/本单由原交互会话继续/).waitFor()
  await m.locator('[name=executionMode]').scrollIntoViewIfNeeded()
  await shot(mobile, 'mobile-interactive-plan')
  const c = await save(m, '手机 · 需要交互构建')
  assert.equal(c.executionPlan.mode, 'interactive')
  assert.equal(c.continuationDefault, undefined)
  assert.match(c.executionPlan.verification, /确认构建/)
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true)
  m = await form(admin, '仅本单关闭')
  await m.getByLabel('仅本单不自动继续', { exact: true }).check()
  const x = await save(m, '仅本单关闭')
  assert.equal(x.continuationDefault, undefined)
  assert.ok((await admin.getByText('relay-home', { exact: true }).count()) > 0)
  // Real isolated Worker receipt, no actual model or production task is touched.
  const epoch = randomBytes(16).toString('hex'),
    runId = randomBytes(16).toString('hex')
  await f.call('agy-device', '/wake-device/session', {
    taskId: a.id,
    sender: 'admin',
    purpose: 'takeover',
    sessionMode: 'bound',
    epoch,
    enabled: true,
  })
  const evidence = {
    commit: 'a'.repeat(40),
    artifactHash: 'b'.repeat(64),
    scope: '合成回执',
    checks: [{ name: 'sample', status: 'passed', result: '演示样例通过' }],
  }
  let q = (
    await f.call('agy', '/tasks/' + a.id + '/submit', {
      version: claimed.version,
      note: '合成交付',
      evidence,
    })
  ).task
  q = (
    await f.call('dot-review', '/tasks/' + a.id + '/revise', {
      version: q.version,
      note: '合成修改要求',
      verification: { ...evidence, checks: [{ name: 'sample', status: 'failed', result: '模拟受阻' }] },
      findings: [{ key: 'receipt-check', category: 'product_blocker', note: '需要修改' }],
    })
  ).task
  const job = (await f.call('agy-device', '/wake-device/next-v2', { reviewProtocol: 1 })).next
  const started = await f.call('agy-device', '/wake-device/' + job + '/start', {
    run: runId,
    reviewProtocol: 1,
    sessionProtocol: 1,
  })
  assert.equal(started.wake.taskId, a.id)
  const detailed = 'BLOCKED：Permission denied for test command.\n只在完整回执出现的合成详情。'
  await f.call('agy-device', '/wake-device/' + job + '/finish', { run: runId, ok: false, result: detailed })
  const blocked = (await f.call('admin', '/tasks/' + a.id)).task
  assert.ok(blocked.wakeReceipt)
  const currentDrawer = admin.locator('dialog.drawer[open]')
  if (await currentDrawer.count()) {
    await admin.keyboard.press('Escape')
    await currentDrawer.waitFor({ state: 'hidden' })
  }
  await admin.reload()
  await admin.getByRole('heading', { name: '任务看板', exact: true }).waitFor()
  const bd = await open(admin, blocked)
  await bd
    .locator('.latest')
    .getByText(/原会话需要交互权限才能继续/)
    .waitFor()
  assert.equal(
    await bd
      .getByText(/原会话需要交互权限才能继续/)
      .filter({ visible: true })
      .count(),
    1,
  )
  assert.equal(
    await bd.getByText('只在完整回执出现的合成详情。', { exact: true }).filter({ visible: true }).count(),
    0,
  )
  await bd.getByRole('link', { name: '查看回执 #' + job }).click()
  await admin.locator('.reader').waitFor()
  await admin.locator('.reader').getByText('只在完整回执出现的合成详情。', { exact: true }).waitFor()
  await shot(admin, 'desktop-wake-receipt')
  assert.deepEqual(errors, [])
  console.log(
    JSON.stringify({
      pass: true,
      policySavedOnce: true,
      inheritedDesktopMobile: true,
      claimAutoGrant: claimed.continuationGrant.remaining,
      missingOriginalAction: true,
      interactivePlan: c.executionPlan.mode,
      oneTaskOptOut: true,
      detailedReceiptOnce: true,
      homeAccountDisplay: true,
      touchSummaryHeight: box.height,
      pageErrors: errors.length,
    }),
  )
} finally {
  await browser.close()
  await f.mf.dispose()
}
