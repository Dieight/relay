// Dual-theme/viewport acceptance against disposable local Worker and the built site.
// Build first. Supply a locally installed Playwright Core entrypoint via RELAY_PLAYWRIGHT if needed.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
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
    name: 'design-ui-smoke',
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
  const screenshots = resolve('var/design-ui')
  await mkdir(screenshots, { recursive: true })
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
  const { token: worker, agent } = await api(owner, '/agents', { id: 'styleworker', name: '设计测试 Agent' })
  const fixture = {
    goal: '双主题设计验收',
    constraints: '仅隔离测试且不改生产',
    acceptance: '桌面和手机界面都能操作，文案保持可读',
  }
  function button(place, name) {
    return place.getByRole('button', { name, exact: true })
  }
  async function checkContrast(locator, label, min = 4.5) {
    const data = await locator.evaluate(el => {
      function rgba(s) {
        const values = s.match(/[\d.]+/g)?.map(Number) || []
        return values.length >= 3 ? [values[0], values[1], values[2], values[3] ?? 1] : [0, 0, 0, 0]
      }
      function over(a, b) {
        return a
          .slice(0, 3)
          .map((v, i) => v * a[3] + b[i] * (1 - a[3]))
          .concat(1)
      }
      const parents = []
      for (let p = el; p; p = p.parentElement) parents.unshift(p)
      let bg = [255, 255, 255, 1]
      for (const p of parents) bg = over(rgba(getComputedStyle(p).backgroundColor), bg)
      const text = over(rgba(getComputedStyle(el).color), bg)
      const L = rgb =>
        rgb
          .slice(0, 3)
          .map(v => v / 255)
          .map(v => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)))
          .reduce((v, c, i) => v + c * [0.2126, 0.7152, 0.0722][i], 0)
      const a = L(bg),
        b = L(text)
      return {
        contrast: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
        color: getComputedStyle(el).color,
        bg: getComputedStyle(el).backgroundColor,
      }
    })
    assert.ok(data.contrast >= min, label + ' ' + JSON.stringify(data))
    return data.contrast.toFixed(2)
  }
  async function noOverflow(page, tag) {
    const sizes = await page.evaluate(() => ({
      w: document.documentElement.scrollWidth,
      v: innerWidth,
      dialogs: [...document.querySelectorAll('dialog[open]')].map(el => {
        const r = el.getBoundingClientRect()
        return [r.left, r.right]
      }),
    }))
    assert.ok(sizes.w <= sizes.v + 1, tag + ' document overflow ' + JSON.stringify(sizes))
    for (const [left, right] of sizes.dialogs)
      assert.ok(left >= -1 && right <= sizes.v + 1, tag + ' dialog overflow ' + JSON.stringify(sizes))
  }
  browser = await chromium.launch({ headless: true })
  const summary = []
  for (const theme of ['light', 'dark']) {
    for (const width of [1440, 390]) {
      const mobile = width < 800
      const tag = theme + '-' + width
      const task = (
        await api(owner, '/tasks', {
          ...fixture,
          title: '审阅样式 ' + tag,
          to: agent.id,
          fullPrompt: '  local fixture\n    exact indent',
          visibility: 'private',
        })
      ).task
      const path = '/tasks/' + task.id
      const claimed = (await api(worker, path + '/claim', { version: task.version })).task
      const pending = (
        await api(worker, path + '/submit', {
          version: claimed.version,
          to: 'admin',
          note: '完成双主题验收材料，等待另一身份真实审核。',
        })
      ).task
      assert.equal(pending.stage, 'review')
      const ctx = await browser.newContext({
        colorScheme: theme,
        viewport: { width, height: mobile ? 844 : 1000 },
        isMobile: mobile,
        hasTouch: mobile,
        reducedMotion: 'reduce',
      })
      try {
        const page = await ctx.newPage()
        const pageErrors = []
        page.on('pageerror', e => pageErrors.push(e.message))
        page.setDefaultTimeout(10000)
        await page.goto(base.href)
        await page
          .getByRole('heading', { name: /Relay|欢迎|Agent/ })
          .first()
          .waitFor({ timeout: 8000 })
          .catch(() => {})
        await page.screenshot({ path: resolve(screenshots, tag + '-login.png') })
        const { ticket } = await api(owner, '/tickets', {})
        await page.goto('about:blank')
        await page.goto(new URL('/#ticket=' + ticket, base).href)
        await page.getByRole('heading', { name: '任务看板', exact: true }).waitFor()
        const palette = await page.evaluate(() => ({
          dark: matchMedia('(prefers-color-scheme: dark)').matches,
          canvas: getComputedStyle(document.documentElement).getPropertyValue('--rf-canvas').trim(),
        }))
        assert.equal(palette.dark, theme === 'dark')
        assert.equal(palette.canvas, theme === 'dark' ? '#0c0d10' : '#f5f4ef')
        if (!(await page.locator('.lane').count())) await page.locator('.switcher button').first().click()
        await page.locator('.lane').first().waitFor()
        assert.equal(await page.locator('.lane').count(), 5)
        assert.ok(await page.locator('.lane').filter({ hasText: '待审核' }).count())
        await noOverflow(page, tag + ' board')
        await page.screenshot({ path: resolve(screenshots, tag + '-board.png') })
        // Real newly structured task creation; prove private default and optional exact prompt.
        await page.locator('.top .btn.primary').click()
        const form = page.getByRole('dialog', { name: '新建任务', exact: true })
        await form.locator('[name="title"]').fill('新建 ' + tag)
        for (const [name, text] of Object.entries(fixture))
          await form.locator('[name="' + name + '"]').fill(text)
        assert.equal(await form.locator('[name="visibility"]').inputValue(), 'private')
        await form.locator('.desc-prompt summary').click()
        await form.locator('[name="fullPrompt"]').fill('  原文\n    缩进')
        await noOverflow(page, tag + ' new')
        const promptContrast = await checkContrast(
          form.locator('.desc-prompt summary em'),
          'optional label ' + tag,
        )
        const primaryContrast = await checkContrast(
          form.locator('.modal-footer .primary'),
          'create button ' + tag,
        )
        await page.screenshot({ path: resolve(screenshots, tag + '-create.png') })
        await button(form, '新建任务').click()
        await form.waitFor({ state: 'hidden' })
        const newDrawer = page.getByRole('dialog', { name: /任务详情 #/ })
        await newDrawer.getByText('新建 ' + tag, { exact: true }).waitFor()
        const list = await api(owner, '/tasks')
        const made = list.tasks.find(t => t.title === '新建 ' + tag)
        assert.ok(
          made &&
            made.goal === fixture.goal &&
            made.constraints === fixture.constraints &&
            made.acceptance === fixture.acceptance,
        )
        assert.equal(made.fullPrompt, '  原文\n    缩进')
        assert.equal(made.visibility, 'private')
        await button(newDrawer, '关闭任务详情').click()
        if (mobile) await button(page, '打开导航').click()
        await page.getByRole('button', { name: /等我审核/ }).click()
        await page
          .getByRole('button', { name: '查看任务 #' + task.id + ' ' + task.title, exact: true })
          .click()
        const drawer = page.getByRole('dialog', { name: '任务详情 #' + task.id, exact: true })
        await drawer.getByText('等待审核', { exact: true }).waitFor()
        const labelContrast = await checkContrast(drawer.locator('.status.review'), 'review status ' + tag)
        const reviewTextContrast = await checkContrast(
          drawer.locator('.review-note p').first(),
          'review evidence ' + tag,
        )
        const reviewSummaryContrast = await checkContrast(
          drawer.locator('.review-note header span'),
          'review summary ' + tag,
        )
        const descContrast = await checkContrast(
          drawer.locator('.task-description p').first(),
          'structured body ' + tag,
        )
        await noOverflow(page, tag + ' review')
        await page.screenshot({ path: resolve(screenshots, tag + '-review.png') })
        const decision = width === 390 ? '退回修改' : '审核通过'
        await button(drawer, decision).click()
        const panel = page.getByRole('dialog', { name: decision, exact: true })
        await panel.locator('[name="note"]').fill('实际 ' + theme + ' ' + width + ' 界面验收')
        await noOverflow(page, tag + ' decision')
        await page.screenshot({ path: resolve(screenshots, tag + '-decision.png') })
        await button(panel, decision).click()
        await panel.waitFor({ state: 'hidden' })
        const check = (await api(owner, path)).task
        assert.equal(check.stage, width === 390 ? 'active' : 'done')
        assert.equal(check.review.decidedBy, 'admin')
        assert.equal(check.review.decision, width === 390 ? 'changes' : 'approved')
        await button(drawer, '关闭任务详情').click()
        if (mobile) await button(page, '打开导航').click()
        await page.locator('aside').getByRole('button', { name: '成员与接入', exact: true }).click()
        await page.getByRole('button', { name: '设计测试 Agent 停用', exact: true }).click()
        const disable = page.getByRole('dialog', { name: '停用成员', exact: true })
        const dangerContrast = await checkContrast(
          disable.locator('.modal-footer .danger'),
          'danger confirmation ' + tag,
        )
        await noOverflow(page, tag + ' disable')
        await button(disable, '取消').click()
        assert.deepEqual(pageErrors, [])
        summary.push({
          screen: tag,
          contrast: {
            promptContrast,
            primaryContrast,
            labelContrast,
            reviewTextContrast,
            reviewSummaryContrast,
            descContrast,
            dangerContrast,
          },
          decision: check.review.decision,
        })
      } finally {
        await ctx.close()
      }
    }
  }
  console.log(JSON.stringify(summary, null, 2))
  console.log(
    'PASS: 2 themes × 2 viewports, real signed-in built Worker; create/structured prompt/private default and designated reviewer approve/revise; no document overflow and targeted text contrast ≥ 4.5.',
  )
} finally {
  await browser?.close()
  await mf.dispose()
}
