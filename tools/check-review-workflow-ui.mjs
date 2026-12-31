import assert from 'node:assert/strict'
import { reviewPreview, exampleEvidence } from './review-preview-fixture.mjs'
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
const draw = (page, id) => page.getByRole('dialog', { name: '任务详情 #' + id, exact: true })
const modal = (page, name) => page.getByRole('dialog', { name, exact: true })
const open = async (page, t) => {
  await page.getByRole('button', { name: '查看任务 #' + t.id + ' ' + t.title }).click()
  await draw(page, t.id).waitFor()
}
async function login(actor, w = 1366, h = 900, dark = false) {
  const ctx = await browser.newContext({
    viewport: { width: w, height: h },
    colorScheme: dark ? 'dark' : 'light',
    locale: 'zh-CN',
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
async function fill(form, name, value) {
  const elm = form.locator('[name="' + name + '"]')
  await elm.fill(value)
}
async function act(page, t, button, title, fields = {}) {
  await btn(draw(page, t.id), button).click()
  const form = modal(page, title)
  await form.waitFor()
  for (const [name, value] of Object.entries(fields)) await fill(form, name, value)
  return form
}
async function submit(form, title) {
  await btn(form, title).click()
  await form.waitFor({ state: 'hidden' })
}
try {
  const admin = await login('admin'),
    codex = await login('codex'),
    reviewer = await login('dot-review'),
    mobile = await login('admin', 390, 844, true)
  await reviewer.getByRole('button', { name: /^消息收件箱/ }).click()
  const inbox = reviewer.getByRole('region', { name: '个人消息收件箱' })
  await inbox.waitFor()
  const notice = reviewer.locator('article.inbox-entry').filter({ hasText: f.tasks.technical.title })
  await notice.getByText('Relay 系统通知', { exact: true }).waitFor()
  await notice.getByText(/待技术审核 · 未读/).waitFor()
  await shot(reviewer, 'desktop-directed-review-inbox')
  await notice.getByRole('button', { name: '打开工单' }).click()
  await draw(reviewer, f.tasks.technical.id).waitFor()
  await reviewer.keyboard.press('Escape')
  await reviewer.getByRole('button', { name: /^任务看板/ }).click()
  await btn(admin, '新建任务').click()
  const create = modal(admin, '新建任务')
  await create.waitFor()
  for (const [name, value] of Object.entries({
    title: '真实 UI 建单验收',
    goal: '完成体验页面',
    constraints: '隔离数据',
    acceptance: '双阶段确认',
  }))
    await fill(create, name, value)
  assert.equal(await create.locator('[name="wfStructured"]').isChecked(), true)
  await create.locator('[name="wfMethod"]').selectOption('preview')
  await create.locator('[name="wfReviewer"]').selectOption('admin')
  await create.locator('[name="to"]').selectOption('codex')
  await shot(admin, 'desktop-create-workflow')
  await submit(create, '新建任务')
  const created = (await f.call('admin', '/tasks')).tasks.find(t => t.title === '真实 UI 建单验收')
  assert.equal(created.target, 'codex')
  assert.equal(created.workflow.experience.to, 'admin')
  assert.equal(created.workflow.experience.method, 'preview')
  await draw(admin, created.id).waitFor()
  await admin.keyboard.press('Escape')
  await open(admin, f.tasks.handsOn)
  await draw(admin, f.tasks.handsOn.id).getByText('实机体验步骤', { exact: true }).waitFor()
  assert.equal(await draw(admin, f.tasks.handsOn.id).getByRole('link', { name: '打开体验预览' }).count(), 0)
  await shot(admin, 'desktop-hands-on')
  await admin.keyboard.press('Escape')
  let t = f.tasks.experience
  await open(admin, t)
  const x = draw(admin, t.id)
  await x.getByText('等待用户体验', { exact: true }).waitFor()
  await x.getByRole('link', { name: '打开体验预览' }).waitFor()
  assert.equal(await x.getByRole('button', { name: '体验通过', exact: true }).count(), 1)
  assert.equal(await x.getByRole('button', { name: '技术审核通过', exact: true }).count(), 0)
  await shot(admin, 'desktop-experience-drawer')
  const popup = admin.waitForEvent('popup')
  await x.getByRole('link', { name: '打开体验预览' }).click()
  const artifact = await popup
  await artifact.getByRole('heading', { name: '体验样例' }).waitFor()
  await artifact.getByText('试一下交互', { exact: true }).click()
  await artifact.getByText('已展开 · 示例反馈', { exact: true }).waitFor()
  await artifact.close()
  let form = await act(admin, t, '退回体验修改', '退回体验修改', {
    note: '体验反馈：请再次验证实际交互。',
    findingKey0: 'experience-flow',
    findingNote0: '交互需要再复验',
  })
  await submit(form, '退回体验修改')
  t = (await f.call('admin', '/tasks/' + t.id)).task
  assert.equal(t.stage, 'active')
  assert.equal(t.reviewContinuation.state, 'pending')
  await open(codex, t)
  await draw(codex, t.id).getByText('待接续', { exact: true }).waitFor()
  form = await act(codex, t, '手动继续', '我来手动继续')
  await submit(form, '我来手动继续')
  t = (await f.call('codex', '/tasks/' + t.id)).task
  assert.equal(t.reviewContinuation.state, 'running')
  form = await act(codex, t, '提交审核', '提交审核', { note: '同一产物重新体验，复用已验证技术证据' })
  await form.locator('[name="reuseEvidence"]').check()
  assert.equal(await form.locator('[name="evArtifact"]').inputValue(), exampleEvidence.artifactHash)
  await shot(codex, 'desktop-resubmit-reuse')
  await submit(form, '提交审核')
  t = (await f.call('admin', '/tasks/' + t.id)).task
  assert.equal(t.reviewPhase, 'experience')
  assert.equal(t.review.reusedFromRound, 1)
  await mobile.reload()
  await mobile.getByRole('heading', { name: '任务看板', exact: true }).waitFor()
  await open(mobile, t)
  await draw(mobile, t.id).getByText('等待用户体验', { exact: true }).waitFor()
  await shot(mobile, 'mobile-dark-experience')
  const overflow = await mobile.evaluate(() =>
    [document.documentElement, ...document.querySelectorAll('.drawer-body,.review-note,.review-data')]
      .filter(x => x.clientWidth && x.scrollWidth > x.clientWidth + 2)
      .map(x => x.className),
  )
  assert.deepEqual(overflow, [])
  form = await act(mobile, t, '体验通过', '体验通过', { note: '实际体验满意，确认完成。' })
  await form.locator('[name="experienced"]').check()
  await shot(mobile, 'mobile-dark-experience-decision')
  await submit(form, '体验通过')
  t = (await f.call('admin', '/tasks/' + t.id)).task
  assert.equal(t.stage, 'done')
  assert.equal(t.progress, 100)
  const selective = f.tasks.selective
  await open(reviewer, selective)
  await draw(reviewer, selective.id).getByText('逐项复用候选 · 尚待独审', { exact: true }).waitFor()
  form = await act(reviewer, selective, '技术审核通过', '技术审核通过', {
    note: '隔离样例逐项核验',
    verifyScope: '真实浏览器验证逐项复用',
    changeReview: '演示：仅 accessibility 测试变化，核对相同 layout/label 输入与产物',
    changePaths: '1'.repeat(64) + ' ' + '2'.repeat(64) + ' accessibility.test.mjs',
  })
  await form.locator('[name="inheritCheck0"]').check()
  await form.locator('[name="inheritCheck1"]').check()
  await form.locator('[name="confirmInputs"]').check()
  await form.getByRole('button', { name: '删除此项', exact: true }).first().click()
  await form.getByRole('button', { name: '删除此项', exact: true }).first().click()
  assert.equal(await form.locator('[name="verifyName0"]').inputValue(), 'accessibility')
  await fill(form, 'verifyResult0', '重新独立验证 accessibility 成功')
  await shot(reviewer, 'desktop-selective-review')
  await submit(form, '技术审核通过')
  const inherited = (await f.call('admin', '/tasks/' + selective.id)).task
  assert.equal(inherited.stage, 'done')
  assert.equal(inherited.review.inheritedChecks[0].name, 'layout')
  assert.equal(inherited.review.verification.checks[0].name, 'accessibility')
  assert.equal(inherited.review.inheritedChecks[0].confirmations.length, 2)
  assert.equal(inherited.review.inheritedChecks[1].sourceRound, 2)
  await admin.reload()
  await admin.getByRole('heading', { name: '任务看板', exact: true }).waitFor()
  if (await admin.getByRole('dialog', { name: /任务详情/ }).count()) await admin.keyboard.press('Escape')
  await open(admin, inherited)
  const chain = draw(admin, inherited.id).getByText('历次独立确认（2轮）', { exact: true })
  await chain.click()
  await draw(admin, inherited.id)
    .getByText(/第 3 轮 @dot-review/)
    .first()
    .waitFor()
  await shot(admin, 'desktop-confirmation-chain')
  await admin.keyboard.press('Escape')
  const scopeCase = f.tasks.scopeCase
  if (await admin.getByRole('dialog', { name: /任务详情/ }).count()) await admin.keyboard.press('Escape')
  await open(admin, scopeCase)
  await draw(admin, scopeCase.id).getByRole('region', { name: '未解决验收义务' }).waitFor()
  form = await act(admin, scopeCase, '验收范围授权', '验收范围授权', {
    scopeReason: '演示用户明确废弃已过时检查且保留其他验收内容',
  })
  await form.locator('[name="confirmScope"]').check()
  await shot(admin, 'desktop-obligation-authorize')
  await submit(form, '验收范围授权')
  let scoped = (await f.call('admin', '/tasks/' + scopeCase.id)).task
  assert.equal(scoped.reviewScopeGrants[0].replacement, '')
  scoped = (
    await f.call('codex', '/tasks/' + scopeCase.id + '/submit', {
      version: scoped.version,
      note: '演示按批准新范围提交',
      evidence: f.scopeAfter,
    })
  ).task
  await reviewer.reload()
  await reviewer.getByRole('heading', { name: '任务看板', exact: true }).waitFor()
  if (await reviewer.getByRole('dialog', { name: /任务详情/ }).count())
    await reviewer.keyboard.press('Escape')
  await open(reviewer, scoped)
  form = await act(reviewer, scoped, '技术审核通过', '技术审核通过', {
    note: '独立确认用户授权和剩余检查',
    verifyScope: '其余范围实际核验',
    verifyResult0: 'layout 本轮实际测试通过',
    scopeResolveReason0: '独立核对演示用户授权，剩余检查通过且旧义务明确废弃',
  })
  await form.locator('[name="scopeResolve0"]').check()
  await shot(reviewer, 'desktop-obligation-resolve')
  await submit(form, '技术审核通过')
  scoped = (await f.call('admin', '/tasks/' + scopeCase.id)).task
  assert.equal(scoped.stage, 'done')
  assert.equal(scoped.review.obligationResolutions[0].kind, 'scope_change')
  const tech = f.tasks.technical
  await open(reviewer, tech)
  form = await act(reviewer, tech, '技术审核通过', '技术审核通过', {
    note: '独立复核真实隔离产物',
    verifyScope: '组件和测试入口',
    verifyName0: '浏览器复验',
    verifyResult0: '桌面及移动端操作成功',
  })
  await shot(reviewer, 'desktop-technical-evidence-dialog')
  await submit(form, '技术审核通过')
  const after = (await f.call('admin', '/tasks/' + tech.id)).task
  assert.equal(after.reviewPhase, 'experience')
  assert.equal(after.stage, 'review')
  assert.ok(after.review.verification)
  await assert.rejects(f.call('dot-review', '/tasks/' + tech.id), e => e.status === 404)
  await admin.reload()
  await admin.getByRole('heading', { name: '任务看板', exact: true }).waitFor()
  if (await admin.getByRole('dialog', { name: /任务详情/ }).count()) await admin.keyboard.press('Escape')
  await open(admin, f.tasks.diagnostic)
  await draw(admin, f.tasks.diagnostic.id)
    .getByText(/同一问题多次退回/)
    .waitFor()
  await shot(admin, 'desktop-repeat-diagnostic')
  assert.deepEqual(errors, [])
  console.log(
    JSON.stringify({
      ok: true,
      desktop: 1366,
      mobile: 390,
      roles: ['admin', 'codex', 'dot-review'],
      experienceApproved: t.id,
      technicalMovedToExperience: after.id,
      reuse: true,
      previewOpened: true,
      createdWorkflow: created.id,
      handsOn: true,
      selectiveInherited: inherited.id,
      chainLength: inherited.review.inheritedChecks[0].confirmations.length,
      chainShown: true,
      scopeResolution: scoped.id,
      directedInbox: true,
      diagnosis: true,
      errors,
    }),
  )
} finally {
  await browser.close()
  await f.mf.dispose()
}
