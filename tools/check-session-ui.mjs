import assert from 'node:assert/strict'
import { fixture, random } from '../test/wake-fixture.mjs'
import { readFile } from 'node:fs/promises'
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
const errors = []
try {
  const base = await f.mf.ready
  async function show(sender, target, viewport) {
    const task = await f.active(sender, { title: 'Session UI ' + sender })
    const context = await browser.newContext({ viewport, colorScheme: sender === 'codex' ? 'light' : 'dark' })
    const page = await context.newPage()
    page.setDefaultTimeout(15000)
    page.on('pageerror', e => errors.push(e.message))
    const { ticket } = await f.call(sender, '/tickets', {})
    await page.goto(new URL('/#ticket=' + ticket, base).href)
    await page.getByRole('heading', { name: '任务看板', exact: true }).waitFor()
    await page.getByRole('button', { name: '查看任务 #' + task.id + ' ' + task.title, exact: true }).click()
    const panel = page.getByRole('region', { name: 'Agent 唤醒' })
    await panel.getByRole('button', { name: /唤醒 Agent/ }).click()
    const session = panel.getByRole('combobox', { name: '会话模式' })
    await session.waitFor()
    const box = panel.getByRole('textbox', { name: '唤醒问题' })
    const send = panel.getByRole('button', { name: '发送唤醒', exact: true })
    const route = '/tasks/' + task.id
    assert.equal(await session.inputValue(), 'temporary')
    await session.selectOption('bound')
    await panel.getByText(/问答未绑定/).waitFor()
    await box.fill('Bound local test')
    assert.equal(await send.isEnabled(), false)
    await session.selectOption('persistent')
    await send.click()
    await panel.getByText('Bound local test', { exact: true }).waitFor()
    let w = (await f.call(sender, route + '/wakes')).wakes[0]
    assert.equal(w.sessionMode, 'persistent')
    let run = random()
    await f.call(target + '-device', '/wake-device/' + w.id + '/start', { run, sessionProtocol: 1 })
    await f.call(target + '-device', '/wake-device/' + w.id + '/finish', {
      run,
      ok: true,
      result: 'Persistent simulated reply',
    })
    await panel.getByText('Persistent simulated reply', { exact: true }).waitFor()
    await panel.getByRole('button', { name: '重置持久会话', exact: true }).click()
    await panel.getByRole('button', { name: '确认解除（中止待处理请求）', exact: true }).click()
    await panel.getByRole('button', { name: '重置持久会话', exact: true }).waitFor({ state: 'hidden' })
    assert.equal((await f.call(sender, route + '/wakes')).targets[0].sessions, undefined)
    const epoch = random()
    await f.call(target + '-device', '/wake-device/session', {
      taskId: task.id,
      sender,
      purpose: 'ask',
      sessionMode: 'bound',
      epoch,
      enabled: true,
    })
    await panel.getByRole('button', { name: '解绑 / 更换', exact: true }).waitFor()
    await session.selectOption('bound')
    await box.fill('Bound revalidation')
    await send.click()
    await panel.getByText('Bound revalidation', { exact: true }).waitFor()
    w = (await f.call(sender, route + '/wakes')).wakes[0]
    assert.equal(w.sessionMode, 'bound')
    assert.equal(w.sessionEpoch, epoch)
    await panel.getByRole('button', { name: '解绑 / 更换', exact: true }).click()
    await panel.getByRole('button', { name: '确认解除（中止待处理请求）', exact: true }).click()
    await panel.getByText(/问答未绑定/).waitFor()
    assert.equal((await f.call(sender, '/wakes/' + w.id)).wake.state, 'cancelled')
    assert.ok(await panel.getByText('已取消', { exact: true }).count())
    assert.equal((await f.call(sender, route)).task.version, task.version)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    await context.close()
    console.log(sender, {
      viewport: viewport.width,
      temporaryDefault: true,
      persistentReply: true,
      reset: true,
      boundGate: true,
      boundCancel: true,
      noPageOverflow: true,
    })
  }
  await show('codex', 'agy', { width: 1366, height: 900 })
  await show('agy', 'codex', { width: 375, height: 812 })
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
  await f.mf.dispose()
}
