// Local Windows acceptance only. --notify explicitly sends up to three labeled
// Windows tests through the actual resident receiver. No user browser is used.
import assert from 'node:assert/strict'
import { instancePath } from '../client/config.mjs'
import { spawn, fork } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { localBoard, exampleEvidence } from './review-preview-fixture.mjs'

if (process.argv[2] === '--receiver') {
  process.once('message', async ({ origin, key }) => {
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.ok(process.env.LOCALAPPDATA.startsWith(join(realpathSync('var'), 'notice-')))
    const request = globalThis.fetch
    globalThis.fetch = (url, init) => {
      const u = new URL(url)
      assert.equal(u.origin, 'https://relay.example.invalid')
      assert.ok(u.pathname.startsWith('/api/v1/notice-'))
      return request(origin + u.pathname, init)
    }
    const { save } = await import('../client/vault.mjs')
    const { pairNotices } = await import('../client/notices.mjs')
    const { serve } = await import('../client/wake.mjs')
    save('admin', key)
    await pairNotices(true)
    mkdirSync(instancePath('wake'), { recursive: true })
    await serve({ testOrigin: origin, interval: 1000 })
    process.send('ready')
  })
} else await main()
async function main() {
  const { chromium } = await import(
    process.env.RELAY_PLAYWRIGHT
      ? pathToFileURL(resolve(process.env.RELAY_PLAYWRIGHT)).href
      : 'playwright-core'
  )
  const notify = process.argv[2] === '--notify'
  const cases = process.argv.slice(3)
  assert.ok(cases.every(k => ['page', 'window', 'exit'].includes(k)))
  mkdirSync('var', { recursive: true })
  const root = mkdtempSync(join(realpathSync('var'), 'notice-'))
  const f = await localBoard()
  const origin = f.home.origin
  const errors = []
  let worker, server
  const opts = {
    env: {
      ...process.env,
      LOCALAPPDATA: root,
      APPDATA: join(root, 'apps'),
      RELAY_ORIGIN: 'https://relay.example.invalid',
    },
    windowsHide: true,
  }
  try {
    server = await chromium.launchServer({
      headless: true,
      ...(process.env.RELAY_TEST_CHROME ? { executablePath: process.env.RELAY_TEST_CHROME } : {}),
    })
    const browser = await chromium.connect(server.wsEndpoint())
    const testBrowser = server.process()
    const login = async width => {
      const ctx = await browser.newContext({
        viewport: { width, height: width === 390 ? 844 : 900 },
        colorScheme: width === 390 ? 'dark' : 'light',
      })
      const page = await ctx.newPage()
      page.setDefaultTimeout(12000)
      page.on('pageerror', e => errors.push(String(e)))
      await page.goto(origin + '/preview/admin')
      await page.getByRole('heading', { name: '任务看板', exact: true }).waitFor()
      return page
    }
    const prepare = async method => {
      const task = await f.active('codex', {
        title: '终审隔离验证 ' + (method ?? '技术'),
        workflow: { structured: true, ...(method ? { experience: { method, to: 'admin' } } : {}) },
      })
      const path = '/tasks/' + task.id
      await f.call('admin', path + '/follow', { enabled: true })
      const t = (
        await f.call('codex', path + '/submit', {
          version: task.version,
          note: '合成候选',
          evidence: exampleEvidence,
          ...(method
            ? {
                experienceEntry:
                  method === 'preview' ? origin + '/preview/artifact' : '仅在隔离的测试设备上验证',
              }
            : {}),
        })
      ).task
      return {
        id: t.id,
        approve: () =>
          f.call(
            'dot-review',
            path + '/approve',
            { version: t.version, note: '隔离验收', verification: exampleEvidence, findings: [] },
            'approval-' + t.id,
          ),
      }
    }
    const t = (
      await f.call('dot', '/tasks', {
        title: '在指定目录执行本机验证',
        goal: '执行合成验收',
        constraints: '仅限独立工作树',
        acceptance: '真实回执与独立复核',
        visibility: 'private',
        project: 'Relay',
        to: 'codex',
        reviewMode: 'independent',
        reviewer: 'dot-review',
        workflow: { structured: true },
        executionPlan: { mode: 'interactive', verification: '交互验收' },
      })
    ).task
    const desktop = await login(1366),
      mobile = await login(390)
    for (const [page, size] of [
      [mobile, 'mobile'],
      [desktop, 'desktop'],
    ]) {
      await page.getByRole('button', { name: '查看任务 #' + t.id + ' ' + t.title }).click()
      const panel = page.getByRole('region', { name: 'Agent 唤醒' })
      await panel.getByRole('button', { name: /唤醒 Agent/ }).click()
      const start = panel.getByRole('button', { name: '授权并启动 @codex' })
      await start.waitFor()
      await start.scrollIntoViewIfNeeded()
      await page.evaluate(() => document.fonts.ready)
      await page.waitForTimeout(300)
      assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
      await page.screenshot({ path: 'var/start-' + size + '.png', animations: 'disabled' })
      if (page === desktop) {
        await start.click()
        await panel.getByText(/定向启动 · 持久会话/).waitFor()
      }
    }
    const jobs = (await f.call('admin', '/tasks/' + t.id + '/wakes')).wakes
    assert.ok(
      jobs.length === 1 && jobs[0].directedStart && jobs[0].state === 'queued' && jobs[0].target === 'codex',
    )
    assert.deepEqual(errors, [])
    console.log('PASS actual admin desktop + mobile, one directed request, no overflow or page errors')
    await mobile.context().close()
    await desktop.context().close()
    if (!notify) {
      const review = await prepare(null)
      await review.approve()
      const page = await login(1366)
      await page.goto(origin + '/#task-' + review.id)
      await page.getByText('等待用户反馈或明确上线授权。', { exact: false }).waitFor()
      await page.getByRole('button', { name: '重新打开', exact: true }).click()
      const form = page.getByRole('dialog', { name: '重新打开', exact: true })
      assert.ok(await form.getByRole('checkbox').isChecked())
      await form.locator('textarea[name="note"]').fill('反馈交回原执行人')
      await page.screenshot({ path: 'var/feedback.png', animations: 'disabled' })
      await form.getByRole('button', { name: '重新打开', exact: true }).click()
      await form.waitFor({ state: 'hidden' })
      const reopened = (await f.call('admin', '/tasks/' + review.id)).task
      assert.deepEqual(
        [reopened.stage, reopened.target, reopened.note],
        ['ready', 'codex', '反馈交回原执行人'],
      )
      assert.deepEqual(errors, [])
      console.log('PASS approved task deep-link, feedback to original owner without auto-claim')
      return
    }
    worker = fork(fileURLToPath(import.meta.url), ['--receiver'], {
      ...opts,
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    })
    const ready = once(worker, 'message', { signal: AbortSignal.timeout(25000) })
    worker.send({ origin, key: f.token.admin })
    assert.equal((await ready)[0], 'ready')
    const log = join(instancePath('wake', { ...process.env, LOCALAPPDATA: root }), 'receiver.log')
    const history = () =>
      existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : []
    const held = await login(1366)
    const page = await held.context().newPage()
    await page.goto(origin)
    await page.getByRole('heading', { name: '任务看板', exact: true }).waitFor()
    for (const [phase, method] of [
      ['page', null],
      ['window', 'preview'],
      ['exit', 'hands_on'],
    ]) {
      if (phase === 'page') {
        await page.close()
        assert.ok(page.isClosed() && !held.isClosed())
      } else if (phase === 'window') {
        await held.context().close()
        assert.ok(browser.isConnected() && browser.contexts().length === 0 && testBrowser.exitCode === null)
      } else {
        await server.close()
        assert.ok(!browser.isConnected() && (testBrowser.exitCode !== null || testBrowser.signalCode))
        server = null
      }
      if (cases.length && !cases.includes(phase)) continue
      const task = await prepare(method)
      await task.approve()
      await task.approve().catch(e => assert.equal(e.status, 404))
      for (let i = 0; i < 80 && !history().some(r => r.job === task.id); i++) await delay(300)
      await delay(2500)
      const events = history().filter(r => r.job === task.id)
      console.log(
        JSON.stringify({
          phase,
          task: task.id,
          method,
          events,
          browserExited: testBrowser.exitCode !== null,
        }),
      )
      assert.equal(events.length, 1)
      assert.equal(events[0].state, 'delivered')
    }
    assert.deepEqual(errors, [])
  } finally {
    if (worker && worker.exitCode === null) {
      const stop = spawn(process.execPath, ['client/wake.mjs', 'stop'], { ...opts, stdio: 'ignore' })
      await once(stop, 'exit')
      if (worker.exitCode === null) worker.kill()
    }
    await server?.close()
    await f.mf.dispose()
  }
}
