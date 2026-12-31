import assert from 'node:assert/strict'
import { reviewPreview, exampleEvidence } from './review-preview-fixture.mjs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mkdir } from 'node:fs/promises'
const { chromium } = await import(
  process.env.RELAY_PLAYWRIGHT ? pathToFileURL(resolve(process.env.RELAY_PLAYWRIGHT)).href : 'playwright-core'
)
const f = await reviewPreview(),
  browser = await chromium.launch({
    headless: true,
    ...(process.env.RELAY_TEST_CHROME ? { executablePath: process.env.RELAY_TEST_CHROME } : {}),
  }),
  errors = [],
  shots = process.env.RELAY_REVIEW_SHOTS
const button = (ctx, name) => ctx.getByRole('button', { name, exact: true }),
  modal = (page, name) => page.getByRole('dialog', { name, exact: true }),
  drawer = (page, t) => page.getByRole('dialog', { name: '任务详情 #' + t.id, exact: true })
const fresh = (actor, t) => f.call(actor, '/tasks/' + t.id).then(r => r.task)
const reader = page => page.locator('.reader'),
  rail = page => reader(page).locator('.reader-actions')
async function login(actor, w = 1366, h = 900, dark = false) {
  const ctx = await browser.newContext({
    viewport: { width: w, height: h },
    colorScheme: dark ? 'dark' : 'light',
    locale: 'zh-CN',
  })
  const page = await ctx.newPage()
  page.setDefaultTimeout(16000)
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
async function fill(form, fields) {
  for (const [key, val] of Object.entries(fields))
    await form.locator('[name="' + key + '"]').fill(String(val))
}
async function submit(form, name) {
  await button(form, name).click()
  await form.waitFor({ state: 'hidden' })
}
async function openTask(page, t) {
  await page.getByRole('button', { name: '查看任务 #' + t.id + ' ' + t.title }).click()
  await drawer(page, t).waitFor()
}
async function openReader(page, t, chapter) {
  await page.goto(new URL('/#read-' + t.id + '/' + chapter, f.home).href)
  await reader(page).waitFor()
  await reader(page).locator('.rd-task-title').filter({ hasText: t.title }).waitFor()
}
async function jump(page) {
  await page.getByRole('button', { name: '前往工单操作', exact: true }).filter({ visible: true }).click()
  await rail(page).waitFor()
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'reader-task-actions')
}
async function hitSizes(locator, min = 44) {
  const sizes = await locator.locator('button').evaluateAll(els =>
    els
      .filter(e => e.getClientRects().length)
      .map(e => ({
        name: e.textContent.trim(),
        w: e.getBoundingClientRect().width,
        h: e.getBoundingClientRect().height,
      })),
  )
  assert.ok(sizes.length)
  for (const box of sizes) {
    assert.ok(box.h >= min - 0.5 && box.w >= 44 - 0.5, JSON.stringify(box))
  }
  return sizes
}
async function fits(page) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true)
  assert.equal(
    await reader(page)
      .locator('.rd-scroll')
      .evaluate(e => e.scrollWidth <= e.clientWidth + 2),
    true,
  )
}
async function create(admin, level, title) {
  await button(admin, '新建任务').click()
  const form = modal(admin, '新建任务')
  await form.waitFor()
  await fill(form, {
    title,
    goal: '使用真实页面完成操作',
    constraints: '仅隔离样例',
    acceptance: '实际回执通过',
  })
  assert.equal(await form.locator('[name="reviewer"]').inputValue(), 'dot-review')
  if (await form.locator('details:has([name=reviewLevel]):not([open]) > summary').count())
    await form.locator('details:has([name=reviewLevel]):not([open]) > summary').click()
  await form.locator('[name="reviewLevel"]').selectOption(level)
  assert.equal(await form.locator('[name="reviewer"]').inputValue(), 'dot-review')
  assert.equal(await form.locator('[name="wfMethod"]').inputValue(), 'none')
  await form.locator('[name="to"]').selectOption('codex')
  await shot(admin, 'desktop-default-' + level)
  await submit(form, '新建任务')
  const t = (await f.call('admin', '/tasks')).tasks.find(x => x.title === title)
  assert.equal(t.reviewPlan.to, 'dot-review')
  assert.equal(t.reviewPlan.level, level)
  assert.equal(t.workflow.experience, undefined)
  await drawer(admin, t).waitFor()
  await admin.keyboard.press('Escape')
  return t
}
try {
  const admin = await login('admin'),
    codex = await login('codex'),
    reviewer = await login('dot-review'),
    mobile = await login('admin', 390, 844, true),
    peer = await login('agy')
  const routine = await create(admin, 'routine', '纯技术 · 普通默认独审'),
    oversight = await create(admin, 'oversight', '纯技术 · 大型默认独审')
  await openTask(admin, f.tasks.queued)
  const desktopSize = await hitSizes(drawer(admin, f.tasks.queued).locator('.task-actions'))
  await shot(admin, 'desktop-large-drawer-actions')
  await admin.keyboard.press('Escape')
  await openTask(mobile, f.tasks.queued)
  const mobileSize = await hitSizes(drawer(mobile, f.tasks.queued).locator('.task-actions'), 48)
  await shot(mobile, 'mobile-large-drawer-actions')
  await mobile.keyboard.press('Escape')
  // Same non-owner account can read this private task, but not take executor or reviewer actions.
  await openReader(peer, f.tasks.technical, 'report')
  assert.equal(await rail(peer).count(), 0)
  assert.equal(await peer.getByRole('button', { name: '前往工单操作' }).count(), 0)
  // Actual owner claims, updates and submits from the reading page. Hash stays on the same chapter.
  await openReader(codex, oversight, 'plan')
  const hash = new URL(codex.url()).hash
  await jump(codex)
  await hitSizes(rail(codex), 48)
  await button(rail(codex), '领取任务').click()
  let form = modal(codex, '领取任务')
  await submit(form, '领取任务')
  let task = await fresh('codex', oversight)
  assert.equal(task.owner, 'codex')
  assert.equal(new URL(codex.url()).hash, hash)
  await button(rail(codex), '更新进度').waitFor()
  await button(rail(codex), '更新进度').click()
  form = modal(codex, '更新进度')
  await form.waitFor()
  await fill(form, { progress: 35, note: '阅读页真实进度更新' })
  await submit(form, '更新进度')
  task = await fresh('codex', task)
  assert.equal(task.progress, 35)
  assert.equal(new URL(codex.url()).hash, hash)
  await button(rail(codex), '提交审核').waitFor()
  // Esc closes the modal, not the reader, and unsaved work does not mutate the task.
  await button(rail(codex), '更新进度').click()
  await modal(codex, '更新进度').waitFor()
  await codex.keyboard.press('Escape')
  await modal(codex, '更新进度').waitFor({ state: 'hidden' })
  await reader(codex).waitFor()
  assert.equal(new URL(codex.url()).hash, hash)
  // Stale version is rejected rather than overwritten. Recovery stays in reading mode.
  await button(rail(codex), '更新进度').click()
  form = modal(codex, '更新进度')
  await fill(form, { progress: 44, note: '过时数据' })
  task = (
    await f.call('codex', '/tasks/' + task.id + '/progress', {
      version: task.version,
      progress: 40,
      note: '另一会话实际更新',
    })
  ).task
  await button(form, '更新进度').click()
  await form.getByRole('alert').waitFor()
  await button(form, '查看最新记录').click()
  assert.equal(new URL(codex.url()).hash, hash)
  assert.equal((await fresh('codex', task)).progress, 40)
  await button(rail(codex), '提交审核').click()
  form = modal(codex, '提交审核')
  await fill(form, {
    note: '阅读页真实技术交付',
    evCommit: exampleEvidence.commit,
    evArtifact: exampleEvidence.artifactHash,
    evScope: '隔离验收',
    evName0: '实际构建',
    evResult0: '合成样例通过',
  })
  await shot(codex, 'desktop-reader-submit-dialog')
  await submit(form, '提交审核')
  task = await fresh('codex', task)
  assert.equal(task.review.to, 'dot-review')
  assert.equal(task.stage, 'review')
  assert.equal(new URL(codex.url()).hash, hash)
  // Dedicated reviewer approves from the reader; revoked read access exits safely to the board.
  await openReader(reviewer, task, 'report')
  await jump(reviewer)
  await hitSizes(rail(reviewer), 48)
  await shot(reviewer, 'desktop-reader-review-actions')
  await button(rail(reviewer), '技术审核通过').click()
  form = modal(reviewer, '技术审核通过')
  await fill(form, {
    note: '真实独立样例通过',
    verifyScope: '当前独立验证',
    verifyName0: '独立构建',
    verifyResult0: '合成样例通过',
  })
  await submit(form, '技术审核通过')
  const done = await fresh('admin', task)
  assert.equal(done.stage, 'done')
  await reader(reviewer).waitFor({ state: 'hidden' })
  await assert.rejects(fresh('dot-review', done), e => e.status === 404)
  await reviewer.getByRole('status').filter({ hasText: '审核通过' }).first().waitFor()
  // User on the reading page can return experience or approve; neither action leaves an accessible reader.
  let experience = f.tasks.experience
  await openReader(admin, experience, 'review')
  const experienceHash = new URL(admin.url()).hash
  await jump(admin)
  await button(rail(admin), '退回体验修改').click()
  form = modal(admin, '退回体验修改')
  await fill(form, { note: '阅读页实际体验反馈', findingKey0: 'reader-feedback', findingNote0: '需改善交互' })
  await submit(form, '退回体验修改')
  experience = await fresh('admin', experience)
  assert.equal(experience.stage, 'active')
  assert.equal(new URL(admin.url()).hash, experienceHash)
  await reader(admin).waitFor()
  const hands = f.tasks.handsOn
  await openReader(mobile, hands, 'review')
  const mobileHash = new URL(mobile.url()).hash
  await jump(mobile)
  await fits(mobile)
  await hitSizes(rail(mobile), 48)
  await shot(mobile, 'mobile-dark-reader-actions')
  await button(rail(mobile), '体验通过').click()
  form = modal(mobile, '体验通过')
  await fill(form, { note: '已实际体验合成示例' })
  await form.locator('[name="experienced"]').check()
  await submit(form, '体验通过')
  const final = await fresh('admin', hands)
  assert.equal(final.stage, 'done')
  assert.equal(new URL(mobile.url()).hash, mobileHash)
  await reader(mobile).waitFor()
  await rail(mobile)
    .getByText(/已完成/)
    .waitFor()
  await fits(mobile)
  assert.deepEqual(errors, [])
  console.log(
    JSON.stringify({
      ok: true,
      defaultRoutine: routine.reviewPlan.to,
      defaultOversight: oversight.reviewPlan.to,
      desktopSize,
      mobileSize,
      readerClaimProgressSubmit: true,
      staleProtected: true,
      readerReviewerCompleted: done.id,
      readerExperienceReturn: experience.id,
      readerExperienceApprove: final.id,
      peerReadOnly: true,
      errors,
    }),
  )
} finally {
  await browser.close()
  await f.mf.dispose()
}
