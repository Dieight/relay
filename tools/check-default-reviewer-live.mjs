// Production read-only UI/identity smoke. The only writes are disposable login tickets and
// sessions; every browser task-create POST is blocked. Actual create/submit is covered by
// test/service.test.mjs and tools/check-review-ui.mjs on isolated Worker+DB fixtures.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { read } from '../client/vault.mjs'
import { api, relayOrigin } from '../public/relay.mjs'
const { chromium } = await import(
  process.env.RELAY_PLAYWRIGHT ? pathToFileURL(resolve(process.env.RELAY_PLAYWRIGHT)).href : 'playwright-core'
)
const origin = relayOrigin()
const browser = await chromium.launch({ headless: true })
const results = []
try {
  for (const id of ['admin', 'codex', 'agy', 'dot']) {
    const token = read(id)
    const { me } = await api(token, '/me')
    assert.equal(me.id, id)
    assert.equal(me.accountId, 'relay-home')
    const { ticket } = await api(token, '/tickets', {})
    const ctx = await browser.newContext({ viewport: { width: id === 'agy' ? 390 : 1376, height: 900 } })
    const page = await ctx.newPage()
    let taskPosts = 0,
      signed = false
    try {
      await page.route('**/api/v1/tasks', async route => {
        if (route.request().method() === 'POST') {
          taskPosts++
          await route.abort()
        } else await route.continue()
      })
      // Keep credential only in memory; never print this URL, browser context, or cookies.
      await page.goto(origin + '/#ticket=' + ticket)
      await page.getByRole('heading', { name: '任务看板', exact: true }).waitFor()
      signed = true
      await page.getByTitle('新建任务 (N)').click()
      const form = page.getByRole('dialog', { name: '新建任务', exact: true })
      assert.equal(await form.locator('[name="reviewLevel"]').inputValue(), 'routine')
      assert.equal(await form.locator('[name="reviewMode"]').inputValue(), 'independent')
      assert.equal(await form.locator('[name="reviewer"]').inputValue(), 'dot-review')
      assert.equal(
        await form.locator('[name="reviewMode"] option[value="self"]').count(),
        id === 'dot' ? 1 : 0,
      )
      if (await form.locator('details:has([name=reviewLevel]):not([open]) > summary').count())
        await form.locator('details:has([name=reviewLevel]):not([open]) > summary').click()
      await form.locator('[name="reviewLevel"]').selectOption('oversight')
      assert.equal(await form.locator('[name="reviewer"]').inputValue(), 'dot-review')
      assert.equal(await form.locator('[name="reviewer"]').evaluate(el => el.required), true)
      await form.locator('[name="reviewLevel"]').selectOption('routine')
      await form.locator('[name="reviewMode"]').selectOption('public')
      assert.equal(await form.locator('[name="reviewer"]').inputValue(), '')
      await form.getByRole('button', { name: '取消', exact: true }).click()
      assert.equal(taskPosts, 0)
      results.push({
        id,
        role: me.role,
        routine: 'dot-review',
        oversight: 'dot-review',
        public: 'none',
        taskPosts,
      })
    } finally {
      if (signed)
        await page
          .evaluate(async () => {
            await fetch('/api/v1/logout', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: '{}',
            })
          })
          .catch(() => {})
      await ctx.close()
    }
  }
  const scoped = await api(read('dot-review'), '/me')
  assert.equal(scoped.me.role, 'reviewer')
  console.log(
    JSON.stringify(
      { productionForms: results, reviewer: { id: scoped.me.id, role: scoped.me.role }, mutatedTasks: false },
      null,
      2,
    ),
  )
} catch (err) {
  // Browser navigation errors may include a one-use ticket URL; mask it before reporting.
  console.error(
    '正式表单检查失败：' +
      String(err?.message ?? err)
        .replace(/rt_[a-f0-9]{32}/gi, '<ticket hidden>')
        .slice(0, 500),
  )
  process.exitCode = 1
} finally {
  await browser.close()
}
