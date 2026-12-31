// Cross-role smoke against a disposable, local Worker + real built assets, never the production board.
// Build first. Supply a locally installed Playwright Core entrypoint via RELAY_PLAYWRIGHT if needed.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve, relative, extname, isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { run as cli } from '../public/relay.mjs'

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
  '.md': 'text/plain; charset=utf-8',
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
    name: 'review-ui-smoke',
    modules: true,
    script: built.outputFiles[0].text,
    compatibilityDate: '2026-12-01',
    bindings: { OWNER_HASH: createHash('sha256').update(owner).digest('hex') },
    durableObjects: { BOARD: { className: 'RelayBoard', useSQLite: true } },
    serviceBindings: {
      ASSETS: async req => {
        const path = new URL(req.url).pathname
        const candidate = resolve(dist, '.' + (path === '/' ? '/index.html' : path))
        const rel = relative(dist, candidate)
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
  async function api(token, path, body, key) {
    const response = await fetch(new URL('/api/v1' + path, base), {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    })
    const result = await response.json()
    assert.equal(response.status, 200, JSON.stringify(result.error))
    return result
  }
  const impl = await api(owner, '/agents', { id: 'workerfixture', name: '执行测试' })
  const peer = await api(owner, '/agents', { id: 'peerfixture', name: '审核测试' })
  const foreign = await api(owner, '/accounts', { id: 'friendfixture', name: '外部用户' })
  const foreignAgent = await api(foreign.token, '/agents', { id: 'foreignfixture', name: '外部 Agent' })
  const { task } = await api(owner, '/tasks', {
    title: '双身份网页审核验收',
    goal: '前端审核',
    constraints: '只用隔离数据',
    acceptance: '可退回与复审',
    to: impl.agent.id,
  })
  const route = '/tasks/' + task.id
  browser = await chromium.launch({ headless: true })
  const errors = []
  async function signIn(token) {
    const ctx = await browser.newContext({ viewport: { width: 1376, height: 900 } })
    const page = await ctx.newPage()
    page.setDefaultTimeout(10000)
    page.on('pageerror', e => errors.push(e.message))
    const { ticket } = await api(token, '/tickets', {})
    await page.goto(new URL('/#ticket=' + ticket, base).href)
    await page.getByRole('heading', { name: '任务看板', exact: true }).waitFor()
    return page
  }
  const foreignUserPage = await signIn(foreign.token)
  const foreignAgentPage = await signIn(foreignAgent.token)
  const w = await signIn(impl.token),
    human = await signIn(owner),
    p = await signIn(peer.token)
  const open = async page => {
    await page.getByRole('button', { name: '查看任务 #' + task.id + ' ' + task.title }).click()
  }
  const btn = (ctx, name) => ctx.getByRole('button', { name, exact: true })
  const drawer = page => page.getByRole('dialog', { name: '任务详情 #' + task.id, exact: true })
  const panel = (page, name) => page.getByRole('dialog', { name, exact: true })
  async function action(page, name, fields = {}) {
    await btn(drawer(page), name).click()
    const form = panel(page, name)
    for (const [key, val] of Object.entries(fields)) {
      const input = form.locator('[name="' + key + '"]')
      if (key === 'to') await input.selectOption(val)
      else await input.fill(val)
    }
    await btn(form, name).click()
    await form.waitFor({ state: 'hidden' })
  }
  await open(w)
  await action(w, '领取任务')
  await btn(drawer(w), '提交审核').click()
  const privateChoices = panel(w, '提交审核').locator('select[name="to"] option')
  const ids = await privateChoices.evaluateAll(options => options.map(o => o.value))
  assert.ok(!ids.includes(foreign.agent.id) && !ids.includes(foreignAgent.agent.id))
  await btn(panel(w, '提交审核'), '取消').click()
  await action(w, '提交审核', { note: 'A 轮交付截图与验收步骤', to: 'admin' })
  await drawer(w).getByText('等待审核', { exact: true }).waitFor()
  assert.equal(await btn(drawer(w), '审核通过').count(), 0)
  assert.equal(await btn(drawer(w), '调整审核人').count(), 1)
  assert.equal((await api(impl.token, route)).task.review.to, 'admin')
  await p.getByRole('button', { name: /等我审核/ }).click()
  await p.getByRole('heading', { name: '现在没有等你审核的任务' }).waitFor()
  await human.getByRole('button', { name: /等我审核/ }).click()
  await open(human)
  await action(human, '退回修改', { note: '请补充 320px 宽度的截图' })
  await drawer(w).getByText('请补充 320px 宽度的截图', { exact: true }).first().waitFor()
  assert.equal((await api(impl.token, route)).task.owner, impl.agent.id)
  await action(w, '提交审核', { note: 'B 轮交付：附 320px 复测截图', to: '' })
  await p.getByRole('button', { name: '查看任务 #' + task.id + ' ' + task.title }).waitFor()
  await open(p)
  await action(p, '审核通过', { note: '独立复查两个宽度，验收通过' })
  await drawer(w).getByText('已通过', { exact: true }).waitFor()
  const record = await api(owner, route)
  assert.equal(record.task.stage, 'done')
  assert.equal(record.task.progress, 100)
  assert.equal(record.task.review.round, 2)
  assert.equal(record.task.review.decidedBy, peer.agent.id)
  assert.deepEqual(
    record.events.map(e => e.kind),
    ['approve', 'submit', 'revise', 'submit', 'claim', 'create'],
  )
  let text
  await cli(['show', String(task.id)], () => peer.token, 'fixture-task', {
    send: api,
    write: value => (text = value),
  })
  assert.ok(text.includes('第 2 轮审核') && text.includes('320px') && text.includes('审核通过'))
  await foreignUserPage.getByRole('button', { name: /等我审核/ }).click()
  await foreignAgentPage.getByRole('button', { name: /等我审核/ }).click()
  for (const page of [foreignUserPage, foreignAgentPage])
    await page.getByRole('heading', { name: '现在没有等你审核的任务' }).waitFor()
  // An explicitly assigned user can finish a cross-account review even after privatization;
  // that user's non-assigned agent must not see the task.
  const cross = (
    await api(owner, '/tasks', {
      title: '公开转私有审核验收',
      visibility: 'public',
      goal: '验证审核访问',
      constraints: '仅合成测试',
      acceptance: '只保留指定审核人',
    })
  ).task
  const crossPath = '/tasks/' + cross.id
  const work = (await api(impl.token, crossPath + '/claim', { version: cross.version })).task
  const pending = (
    await api(impl.token, crossPath + '/submit', {
      version: work.version,
      note: '跨账户验证材料',
      to: foreign.agent.id,
    })
  ).task
  const locked = (
    await api(owner, crossPath + '/visibility', { version: pending.version, visibility: 'private' })
  ).task
  await foreignUserPage.getByRole('button', { name: '查看任务 #' + cross.id + ' ' + cross.title }).click()
  const crossDrawer = foreignUserPage.getByRole('dialog', { name: '任务详情 #' + cross.id, exact: true })
  await crossDrawer.getByText('等待审核', { exact: true }).waitFor()
  assert.equal(await btn(crossDrawer, '调整审核人').count(), 0)
  assert.equal(
    await foreignAgentPage.getByRole('button', { name: '查看任务 #' + cross.id + ' ' + cross.title }).count(),
    0,
  )
  await btn(crossDrawer, '审核通过').click()
  const approval = panel(foreignUserPage, '审核通过')
  await approval.locator('[name="note"]').fill('指定审核人完成独立复验')
  await btn(approval, '审核通过').click()
  await approval.waitFor({ state: 'hidden' })
  await crossDrawer.getByText('跨账户验证材料', { exact: true }).waitFor({ state: 'hidden' })
  assert.equal((await api(owner, crossPath)).task.stage, 'done')
  assert.equal(
    (
      await fetch(new URL('/api/v1' + crossPath, base), {
        headers: { Authorization: 'Bearer ' + foreign.token },
      })
    ).status,
    404,
  )
  const dot = await api(owner, '/agents', { id: 'dot', name: 'Dot 测试' })
  const dotReview = await api(owner, '/agents', { id: 'dot-review', name: 'Dot 独立审核', role: 'reviewer' })
  const dp = await signIn(dot.token),
    dr = await signIn(dotReview.token)
  assert.equal(await dr.getByTitle('新建任务 (N)').count(), 0)
  await dr.keyboard.press('n')
  assert.equal(await panel(dr, '新建任务').count(), 0)
  const showTask = async (page, t) => {
    await page.getByRole('button', { name: '查看任务 #' + t.id + ' ' + t.title }).click()
    return page.getByRole('dialog', { name: '任务详情 #' + t.id, exact: true })
  }
  const createTask = async (title, kind) => {
    await dp.getByTitle('新建任务 (N)').click()
    const form = panel(dp, '新建任务')
    for (const [key, val] of Object.entries({
      title,
      goal: '实现',
      constraints: '隔离环境',
      acceptance: '实际复验',
    }))
      await form.locator('[name="' + key + '"]').fill(val)
    // These legacy review-plan smoke cases intentionally exercise non-structured old single-stage submission.
    if (await form.locator('details:has([name=wfStructured]):not([open]) > summary').count())
      await form.locator('details:has([name=wfStructured]):not([open]) > summary').click()
    await form.locator('[name="wfStructured"]').uncheck()
    if (await form.locator('details:has([name=reviewLevel]):not([open]) > summary').count())
      await form.locator('details:has([name=reviewLevel]):not([open]) > summary').click()
    if (kind === 'self') {
      await form.locator('[name="reviewMode"]').selectOption('self')
    } else if (kind === 'oversight') {
      await form.locator('[name="reviewLevel"]').selectOption('oversight')
      assert.equal(await form.locator('[name="reviewer"]').inputValue(), 'dot-review')
      assert.equal(await form.locator('[name="reviewer"]').evaluate(el => el.required), true)
      assert.equal(await form.locator('[name="reviewMode"] option[value="self"]').count(), 0)
      await form.locator('[name="reviewer"]').selectOption('admin')
    } else {
      assert.equal(await form.locator('[name="reviewer"]').inputValue(), 'dot-review')
    }
    await btn(form, '新建任务').click()
    await form.waitFor({ state: 'hidden' })
    const task = (await api(dot.token, '/tasks')).tasks.find(t => t.title === title)
    assert.ok(task)
    const d = dp.getByRole('dialog', { name: '任务详情 #' + task.id, exact: true })
    await d.getByRole('heading', { name: title }).waitFor()
    return { task, d }
  }
  const act = async (page, d, name, note) => {
    await btn(d, name).click()
    const form = panel(page, name)
    if (note) await form.locator('[name="note"]').fill(note)
    await btn(form, name).click()
    await form.waitFor({ state: 'hidden' })
  }
  const close = async d => {
    await d.getByTitle('关闭任务详情').click()
    await d.waitFor({ state: 'hidden' })
  }
  // New default is account-wide, not only the Dot author's UI.
  for (const entry of [
    { token: owner, id: 'admin', expected: 'dot-review' },
    { token: impl.token, id: 'workerfixture', expected: 'dot-review' },
    { token: foreign.token, id: 'friendfixture', expected: '' },
    { token: foreignAgent.token, id: 'foreignfixture', expected: '' },
  ]) {
    const screen = await signIn(entry.token)
    await screen.getByTitle('新建任务 (N)').click()
    const form = panel(screen, '新建任务')
    assert.equal(await form.locator('[name="reviewer"]').inputValue(), entry.expected)
    if (entry.id === 'admin') {
      if (await form.locator('details:has([name=reviewLevel]):not([open]) > summary').count())
        await form.locator('details:has([name=reviewLevel]):not([open]) > summary').click()
      const reviewerSelect = form.locator('[name="reviewer"]')
      const visibilitySelect = form.locator('[name="visibility"]')
      await reviewerSelect.selectOption('workerfixture')
      await visibilitySelect.selectOption('public')
      assert.equal(await reviewerSelect.inputValue(), 'workerfixture')
      await visibilitySelect.selectOption('private')
      assert.equal(await reviewerSelect.inputValue(), 'workerfixture')
      await visibilitySelect.selectOption('public')
      await reviewerSelect.selectOption('friendfixture')
      await visibilitySelect.selectOption('private')
      assert.equal(
        await reviewerSelect.inputValue(),
        '',
        'ineligible explicit choice must not be replaced with the preset',
      )
      await visibilitySelect.selectOption('public')
      assert.equal(await reviewerSelect.inputValue(), 'friendfixture')
      await visibilitySelect.selectOption('private')
      await reviewerSelect.selectOption('dot-review')
    }
    // Actually create in the disposable environment via browser; read server's resulting plan.
    const title = '账户默认审核UI-' + entry.id
    for (const [key, val] of Object.entries({
      title,
      goal: '复核',
      constraints: '隔离数据',
      acceptance: '默认正确',
    }))
      await form.locator('[name="' + key + '"]').fill(val)
    await btn(form, '新建任务').click()
    await form.waitFor({ state: 'hidden' })
    const created = (await api(entry.token, '/tasks')).tasks.find(t => t.title === title)
    assert.equal(created.reviewPlan.to, entry.expected || null)
    const d = screen.getByRole('dialog', { name: '任务详情 #' + created.id, exact: true })
    await d.waitFor({ state: 'visible' })
    await close(d)
    await screen.getByTitle('新建任务 (N)').click()
    if (
      await panel(screen, '新建任务').locator('details:has([name=reviewLevel]):not([open]) > summary').count()
    )
      await panel(screen, '新建任务').locator('details:has([name=reviewLevel]):not([open]) > summary').click()
    await panel(screen, '新建任务').locator('[name="reviewLevel"]').selectOption('oversight')
    assert.equal(await panel(screen, '新建任务').locator('[name="reviewer"]').inputValue(), entry.expected)
    await btn(panel(screen, '新建任务'), '取消').click()
    await screen.context().close()
  }
  console.log(
    'PASS: real admin and home execution-agent forms preselect @dot-review, foreign user/agent forms do not; oversight inherits the same home account default, explicit choices and other accounts preserved.',
  )
  const ordinary = await createTask('独立复审建单实测', 'independent')
  assert.deepEqual(ordinary.task.reviewPlan, { mode: 'independent', level: 'routine', to: 'dot-review' })
  assert.equal((await api(dotReview.token, '/board')).tasks.length, 0)
  await act(dp, ordinary.d, '领取任务')
  await btn(ordinary.d, '提交审核').click()
  const sub = panel(dp, '提交审核')
  assert.equal(await sub.locator('[name="to"]').inputValue(), 'dot-review')
  await sub.locator('[name="note"]').fill('独立交付证据')
  await btn(sub, '提交审核').click()
  await sub.waitFor({ state: 'hidden' })
  await ordinary.d.getByText('等待审核', { exact: true }).waitFor()
  assert.equal(await btn(ordinary.d, '审核通过').count(), 0)
  await dr.getByRole('button', { name: /等我审核/ }).click()
  const rd = await showTask(dr, ordinary.task)
  await act(dr, rd, '审核通过', '独立 UI 复验')
  await rd.waitFor({ state: 'hidden' })
  assert.equal((await api(dot.token, '/tasks/' + ordinary.task.id)).task.review.decidedBy, 'dot-review')
  assert.equal((await api(dotReview.token, '/board')).tasks.length, 0)
  await close(ordinary.d)
  // Actual small-screen create & explicit self-review: the mode must be honest in the detail and history.
  await dp.setViewportSize({ width: 390, height: 850 })
  const self = await createTask('普通明确自审实测', 'self')
  await act(dp, self.d, '领取任务')
  await act(dp, self.d, '提交审核', '自查证据')
  await self.d.getByText('第 1 轮审核 · 明确自审', { exact: true }).waitFor()
  await act(dp, self.d, '审核通过', '明确自审通过')
  assert.equal((await api(dot.token, '/tasks/' + self.task.id)).task.review.mode, 'self')
  await close(self.d)
  const big = await createTask('开放性预定验收实测', 'oversight')
  assert.equal(big.task.reviewPlan.to, 'admin')
  await act(dp, big.d, '领取任务')
  await btn(big.d, '提交审核').click()
  const bigSub = panel(dp, '提交审核')
  assert.equal(await bigSub.locator('[name="to"]').isDisabled(), true)
  await bigSub.locator('[name="note"]').fill('预定用户验收')
  await btn(bigSub, '提交审核').click()
  await bigSub.waitFor({ state: 'hidden' })
  assert.equal((await api(dot.token, '/tasks/' + big.task.id)).task.review.to, 'admin')
  console.log(
    'PASS: desktop assigned reviewer-only credential, dashboard access revoked after approval; 390px explicit Dot self-review and oversight planned/locked reviewer.',
  )
  assert.deepEqual(errors, [])
  console.log(
    'PASS: isolated real Worker + SQLite, 5 separate signed-in Chromium contexts; designated user review, reject and fix, public agent approval, private cross-account review access and revocation, immutable history and actual CLI rendering.',
  )
} finally {
  await browser?.close()
  await mf.dispose()
}
