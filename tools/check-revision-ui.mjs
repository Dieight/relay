import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve, extname, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fixture } from '../test/wake-fixture.mjs'
import { run } from '../public/relay.mjs'

// Use an existing authorized Playwright install, and the built local assets.
// Browser is headless, isolated profile and can only reach this disposable Worker.
// npm run build first. node tools/check-revision-ui.mjs <playwright module> [browser channel]
const modulePath = process.argv[2]
assert.ok(modulePath, 'Provide the path to Playwright index.mjs')
const { chromium } = await import(pathToFileURL(resolve(modulePath)).href)
const root = resolve('dist')
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
}
const f = await fixture(async req => {
  const pathname = new URL(req.url).pathname
  const file = resolve(root, pathname === '/' ? 'index.html' : pathname.slice(1))
  if (!file.startsWith(root + sep)) return new Response('not found', { status: 404 })
  try {
    return new Response(await readFile(file), {
      headers: { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' },
    })
  } catch {
    return new Response('not found', { status: 404 })
  }
})
let browser
const outcomes = []
try {
  const base = (await f.mf.ready).origin
  browser = await chromium.launch({ headless: true, channel: process.argv[3] || 'msedge' })
  const context = await browser.newContext({ viewport: { width: 1700, height: 1000 } })
  await context.route('**/*', route =>
    new URL(route.request().url()).origin === base ? route.continue() : route.abort(),
  )
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const call = (actor, task, action, body = {}) =>
    f.call(actor, '/tasks/' + task.id + '/' + action, { version: task.version, ...body }).then(x => x.task)
  const workflow = { structured: true, experience: { method: 'hands_on', to: 'admin' } }
  const proof = {
    commit: 'a'.repeat(40),
    artifactHash: '1'.repeat(64),
    scope: 'local UI fixture',
    checks: [{ name: 'binary', status: 'passed', result: 'local evidence' }],
  }
  let a = await f.active('agy', { title: '视觉验证工单', workflow })
  let b = await f.active('codex', { title: '旧工单视觉验证' })
  const deliver = () =>
    call('agy', a, 'submit', { note: '提交本机候选', evidence: proof, experienceEntry: '本机合成产物' })
  a = await deliver()
  b = await call('codex', b, 'submit', { note: '旧正式交付' })
  const ready = (
    await f.call('admin', '/tasks', {
      title: '候领引导演练',
      goal: 'g',
      constraints: 'c',
      acceptance: 'a',
      to: 'agy',
    })
  ).task
  let migratedSample = await f.active('agy', { title: '迁移待重提交引导演练' })
  migratedSample = await call('agy', migratedSample, 'submit', { note: '旧版送审' })
  const old = await f.call('admin', '/tasks/' + migratedSample.id + '/migration')
  migratedSample = await call('admin', migratedSample, 'migrate', {
    expectedRound: old.expectedRound,
    expectedMessageId: old.expectedMessageId,
    confirm: true,
    workflow: { structured: true },
  })
  let conflicting = await f.active('agy', { title: '旧正式候选和后续留言不一致' })
  conflicting = await call('agy', conflicting, 'submit', { note: 'commit ' + 'c'.repeat(40) })
  const { ticket } = await f.call('admin', '/tickets', {})
  const session = await context.request.post(base + '/api/v1/session', {
    headers: { Origin: base },
    data: { credential: ticket },
  })
  assert.ok(session.ok(), session.status() + ' ' + (await session.text()))
  let liveResolve
  const liveReady = new Promise(r => (liveResolve = r))
  page.on('websocket', ws => {
    if (ws.url().endsWith('/live')) ws.on('framereceived', () => liveResolve())
  })
  await page.goto(base)
  const cardTitle = '查看任务 #' + a.id + ' ' + a.title
  const card = page
    .locator('article.task-card')
    .filter({ has: page.getByRole('button', { name: cardTitle }) })
  const row = page.locator('article.task-row').filter({ has: page.getByRole('button', { name: cardTitle }) })
  async function inLane(lane, status, label) {
    await page
      .locator('[data-lane="' + lane + '"] article.task-card[data-work-status="' + status + '"]')
      .filter({ has: page.getByRole('button', { name: cardTitle }) })
      .waitFor({ timeout: 15000 })
    if (lane !== 'review')
      assert.equal(
        await page.locator('[data-lane="review"]').getByRole('button', { name: cardTitle }).count(),
        0,
      )
    if (label) assert.ok((await card.innerText()).includes(label))
    await verifyAction(a, card)
    outcomes.push({ lane, status, label })
  }
  async function verifyAction(task, element) {
    let shown
    await run(['show', String(task.id), '--json'], () => f.token.admin, 'task-board', {
      send: (_token, path) => f.call('admin', path),
      write: text => (shown = JSON.parse(text).task),
    })
    const prose = element.locator('[data-next-action]')
    await prose.filter({ hasText: shown.nextAction }).waitFor({ timeout: 10000 })
    assert.ok((await prose.innerText()).includes(shown.nextAction))
    if (shown.workStatus === 'ready') assert.match(shown.nextAction, /@agy.*领取/)
    if (shown.workStatus === 'resubmission') assert.match(shown.nextAction, /迁移.*@agy.*正式重新提交/)
    outcomes.push({ status: shown.workStatus, nextAction: shown.nextAction })
  }
  for (const sample of [ready, migratedSample]) {
    const element = page
      .locator('article.task-card')
      .filter({ has: page.getByRole('button', { name: '查看任务 #' + sample.id + ' ' + sample.title }) })
    await verifyAction(sample, element)
  }
  const conflictName = '查看任务 #' + conflicting.id + ' ' + conflicting.title
  const oldCard = page
    .locator('article.task-card')
    .filter({ has: page.getByRole('button', { name: conflictName }) })
  await verifyAction(conflicting, oldCard)
  // Open drawer before a comment changes the actual candidate (no task version change).
  await oldCard.getByRole('button', { name: conflictName }).click()
  const conflictDetail = page.locator('dialog')
  await verifyAction(conflicting, conflictDetail)
  await f.call('agy', '/tasks/' + conflicting.id + '/messages', {
    text: '记录新候选',
    candidate: { commit: proof.commit, artifactHash: proof.artifactHash },
  })
  await verifyAction(conflicting, conflictDetail)
  assert.match(await conflictDetail.locator('[data-next-action]').innerText(), /管理员.*原执行者正式重新送审/)
  for (const operation of ['approve', 'revise'])
    await assert.rejects(
      call('dot-review', conflicting, operation, { note: '核实' }),
      e => e.code === 'candidate_conflict',
    )
  await page.goto(base)
  await verifyAction(conflicting, oldCard)
  await page.getByRole('button', { name: '列表', exact: true }).click()
  const oldRow = page
    .locator('article.task-row')
    .filter({ has: page.getByRole('button', { name: conflictName }) })
  await verifyAction(conflicting, oldRow)
  assert.match(await oldRow.locator('[data-next-action]').innerText(), /管理员.*原执行者正式重新送审/)
  await page.getByRole('button', { name: '看板', exact: true }).click()
  const confirm = await f.call('admin', '/tasks/' + conflicting.id + '/migration')
  conflicting = await call('admin', conflicting, 'migrate', {
    expectedRound: confirm.expectedRound,
    expectedMessageId: confirm.expectedMessageId,
    confirm: true,
    workflow: { structured: true },
  })
  await verifyAction(conflicting, oldCard)
  conflicting = await call('agy', conflicting, 'submit', { note: '已正式重提', evidence: proof })
  await verifyAction(conflicting, oldCard)
  assert.match(await oldCard.locator('[data-next-action]').innerText(), /@dot-review.*复核/)
  async function take() {
    let out
    await run(['take', String(a.id), '--json'], () => f.token.agy, 'agy-task', {
      actor: 'agy',
      send: (_token, path, body, key) => f.call('agy', path, body, key),
      write: s => (out = JSON.parse(s)),
    })
    return out
  }
  await inLane('review', 'technical_review', '指定审核')
  await Promise.race([
    liveReady,
    new Promise((_, reject) => setTimeout(() => reject(Error('no live revision notification')), 5000)),
  ])
  a = await call('dot-review', a, 'revise', {
    note: '技术修改要求',
    verification: { ...proof, checks: [{ name: 'binary', status: 'failed', result: 'fixture' }] },
    findings: [{ key: 'ui-fix', category: 'product_blocker', note: '修复' }],
  })
  await inLane('revision', 'revision_waiting', '待修改')
  b = await call('dot-review', b, 'revise', { note: '旧工单修改要求' })
  const legacy = page
    .locator('[data-lane="revision"] article.task-card[data-work-status="revision_waiting"]')
    .filter({ hasText: b.title })
  await legacy.waitFor({ timeout: 15000 })
  const taken = await take()
  assert.equal(taken.task.workStatus, 'revision_starting')
  a = (await f.call('admin', '/tasks/' + a.id)).task
  await inLane('revision', 'revision_starting', '接续中')
  a = await call('agy', a, 'progress', { note: '已修复', progress: 85 })
  await inLane('revision', 'revising', '修改中')
  await page.getByRole('button', { name: '列表', exact: true }).click()
  await row.locator('[data-work-status="revising"]').waitFor()
  await row.getByRole('button', { name: cardTitle }).click()
  await page.locator('dialog .detail-tags [data-work-status="revising"]').waitFor()
  await page.locator('dialog').getByRole('link', { name: '大字阅读' }).click()
  await page.locator('.rd-status').filter({ hasText: '修改中' }).waitFor()
  outcomes.push({ view: 'list,drawer,reader', status: 'revising' })
  await page.goto(base)
  await inLane('revision', 'revising', '修改中')
  a = await deliver()
  await inLane('review', 'technical_review', '指定审核')
  a = await call('dot-review', a, 'approve', { note: '技术通过', verification: proof, findings: [] })
  await inLane('review', 'experience_review', '待体验')
  a = await call('admin', a, 'experiencerevise', {
    note: '体验待改',
    artifactHash: proof.artifactHash,
    findings: [{ key: 'ux-fix', category: 'product_blocker', note: '改善' }],
  })
  await inLane('revision', 'revision_waiting', '体验退回')
  a = await call('agy', a, 'progress', { note: '体验反馈修改中', progress: 85 })
  await inLane('revision', 'revising', '修改中')
  // Mobile defaults to the list; verify the same status and six scrollable lanes.
  await page.setViewportSize({ width: 390, height: 844 })
  await page.reload()
  await row.locator('[data-work-status="revising"]').waitFor()
  outcomes.push({ view: 'mobile-list', status: 'revising' })
  await page.getByRole('button', { name: '看板', exact: true }).click()
  await inLane('revision', 'revising', '修改中')
  assert.equal(await page.locator('.kanban .lane').count(), 6)
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ ok: true, headless: true, liveUpdates: true, outcomes }, null, 2))
} finally {
  await browser?.close()
  await f.mf.dispose()
}
