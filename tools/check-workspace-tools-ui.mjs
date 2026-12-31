import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import { reviewPreview } from './review-preview-fixture.mjs'
const { chromium } = await import(
  process.env.RELAY_PLAYWRIGHT ? pathToFileURL(resolve(process.env.RELAY_PLAYWRIGHT)).href : 'playwright-core'
)
const configured = process.env.RELAY_TEST_TOOLS === '1'
const dir = resolve(process.env.RELAY_EVIDENCE || 'var/workspace-navigation')
await mkdir(dir, { recursive: true })
const f = await reviewPreview()
const browser = await chromium.launch({
  headless: true,
  ...(process.env.RELAY_BROWSER_CHANNEL ? { channel: process.env.RELAY_BROWSER_CHANNEL } : {}),
})
const wanted = {
  admin: ['office', 'drop', 'preview', 'go'],
  codex: ['office', 'drop', 'preview'],
  agy: ['office', 'drop', 'preview'],
  'dot-review': ['office'],
  outside: ['office'],
}
const results = []
try {
  const anon = await browser.newPage()
  await anon.goto(f.home.href)
  await anon.getByText(/登录/).first().waitFor()
  assert.equal(await anon.locator('[data-workspace-tools]').count(), 0)
  await anon.close()
  for (const [id, roles] of Object.entries(wanted))
    for (const [width, theme] of [
      [1366, 'light'],
      [390, 'dark'],
    ]) {
      const ctx = await browser.newContext({
        viewport: { width, height: width === 390 ? 844 : 900 },
        colorScheme: theme,
        locale: 'zh-CN',
      })
      const page = await ctx.newPage(),
        errors = []
      page.on('pageerror', e => errors.push(e.message))
      const { ticket } = await f.call(id, '/tickets', {})
      await page.goto(new URL('/#ticket=' + ticket, f.home).href)
      await page.getByRole('heading', { name: '任务看板', exact: true }).waitFor()
      if (width === 390) await page.getByTitle('打开导航', { exact: true }).click()
      const group = page.locator('[data-workspace-tools]')
      if (configured) await group.waitFor()
      else assert.equal(await group.count(), 0)
      const links = configured
        ? await group
            .locator('a')
            .evaluateAll(as => as.map(a => [new URL(a.href).hostname.split('.')[0], a.target, a.rel]))
        : []
      assert.deepEqual(
        links.map(x => x[0]),
        configured ? roles : [],
        id,
      )
      assert.ok(
        links.every(x => x[1] === '_blank' && x[2].includes('noreferrer') && x[2].includes('noopener')),
      )
      const styles = await page.evaluate(() => {
        const css = getComputedStyle(document.documentElement)
        return {
          width: document.documentElement.scrollWidth,
          viewport: innerWidth,
          canvas: css.getPropertyValue('--rf-canvas').trim(),
          accent: css.getPropertyValue('--rf-accent').trim(),
        }
      })
      assert.ok(styles.width <= styles.viewport + 1, JSON.stringify(styles))
      assert.equal(styles.canvas, theme === 'light' ? '#f5f4ef' : '#0c0d10')
      assert.equal(styles.accent, theme === 'light' ? '#d44714' : '#f26835')
      assert.deepEqual(errors, [])
      results.push({ id, width, configured, links: links.map(x => x[0]) })
      await ctx.close()
    }
  await writeFile(
    resolve(dir, configured ? 'configured.json' : 'empty-default.json'),
    JSON.stringify(results, null, 2),
  )
  console.log(JSON.stringify({ configured, views: results.length }))
} finally {
  await browser.close()
  await f.mf.dispose()
}
