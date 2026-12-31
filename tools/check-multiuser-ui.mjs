// Local-only browser acceptance. Build first; supply RELAY_PLAYWRIGHT pointing to playwright-core.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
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
    name: 'multiuser-ui-smoke',
    modules: true,
    script: built.outputFiles[0].text,
    compatibilityDate: '2026-12-01',
    bindings: { OWNER_HASH: createHash('sha256').update(owner).digest('hex') },
    durableObjects: { BOARD: { className: 'RelayBoard', useSQLite: true } },
    serviceBindings: {
      ASSETS: async req => {
        const path = new URL(req.url).pathname
        const candidate = resolve(dist, '.' + (path === '/' ? '/index.html' : path)),
          rel = relative(dist, candidate)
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
  const errors = []
  browser = await chromium.launch({ headless: true })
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
  const btn = (p, name) => p.getByRole('button', { name, exact: true })
  const panel = (p, name) => p.getByRole('dialog', { name, exact: true })
  async function members(page) {
    await btn(page, '成员与接入').first().click()
    await page.getByRole('heading', { name: '工作区成员', exact: true }).waitFor()
  }
  async function board(page) {
    await btn(page, '任务看板').first().click()
    await page.getByRole('heading', { name: '任务看板', exact: true }).waitFor()
  }
  const homeWorker = await api(owner, '/agents', { id: 'home-fixture', name: '测试执行者' })
  const human = await signIn(owner)
  await members(human)
  await btn(human, '邀请账户').click()
  const invite = panel(human, '邀请独立账户')
  await invite.locator('[name=name]').fill('测试朋友')
  await invite.locator('[name=id]').fill('friend-fixture')
  await btn(invite, '创建并签发密钥').click()
  const accountToken = panel(human, '测试朋友 已接入')
  await accountToken.locator('.reveal code').waitFor()
  const friendKey = await accountToken.locator('.reveal code').textContent()
  assert.match(friendKey, /^rl_[a-f0-9]{64}$/)
  await btn(accountToken, '我已保存，关闭').click()
  const friend = await signIn(friendKey)
  await members(friend)
  assert.equal(await btn(friend, '邀请账户').count(), 0)
  await btn(friend, '接入 Agent').last().click()
  const add = panel(friend, '接入 Agent')
  await add.locator('[name=name]').fill('朋友的执行者')
  await add.locator('[name=id]').fill('friend-worker')
  await btn(add, '创建并签发密钥').click()
  const memberToken = panel(friend, '朋友的执行者 已接入')
  await memberToken.locator('.reveal code').waitFor()
  const childKey = await memberToken.locator('.reveal code').textContent()
  assert.equal((await api(childKey, '/me')).me.accountId, 'friend-fixture')
  await btn(memberToken, '我已保存，关闭').click()
  await board(friend)
  await btn(friend, '新建任务').first().click()
  const create = panel(friend, '新建任务')
  await create.locator('[name=title]').fill('朋友的私有测试任务')
  if (await create.locator('[name=goal]').count()) {
    await create.locator('[name=goal]').fill('验证账户边界')
    await create.locator('[name=constraints]').fill('只用隔离测试数据')
    await create.locator('[name=acceptance]').fill('私有不可见，公开可领取')
  } else await create.locator('[name=brief]').fill('验证账户隔离')
  assert.equal(await create.locator('[name=visibility]').inputValue(), 'private')
  await btn(create, '新建任务').click()
  await create.waitFor({ state: 'hidden' })
  const result = await api(friendKey, '/tasks')
  const t = result.tasks.find(x => x.title === '朋友的私有测试任务')
  assert.equal(t.visibility, 'private')
  assert.equal(t.accountId, 'friend-fixture')
  const drawer = p => panel(p, '任务详情 #' + t.id)
  const card = p => p.getByRole('button', { name: '查看任务 #' + t.id + ' ' + t.title, exact: true })
  await board(human)
  assert.equal(await card(human).count(), 0)
  const child = await signIn(childKey)
  await card(child).waitFor()
  await btn(drawer(friend), '切换可见性').click()
  const toggle = panel(friend, '切换任务可见性')
  await toggle.locator('[name=visibility]').selectOption('public')
  await btn(toggle, '切换任务可见性').click()
  await toggle.waitFor({ state: 'hidden' })
  await card(human).waitFor()
  const worker = await signIn(homeWorker.token)
  await card(worker).click()
  await btn(drawer(worker), '领取任务').click()
  const claim = panel(worker, '领取任务')
  await btn(claim, '领取任务').click()
  await claim.waitFor({ state: 'hidden' })
  await drawer(friend).getByText('测试执行者', { exact: true }).first().waitFor()
  await card(human).click()
  await drawer(human).getByRole('heading', { name: t.title, exact: true }).waitFor()
  await btn(drawer(friend), '切换可见性').click()
  await panel(friend, '切换任务可见性').locator('[name=visibility]').selectOption('private')
  await btn(panel(friend, '切换任务可见性'), '切换任务可见性').click()
  await panel(friend, '切换任务可见性').waitFor({ state: 'hidden' })
  await drawer(human).getByText('任务不存在', { exact: false }).waitFor()
  assert.equal(await drawer(human).getByRole('heading', { name: t.title, exact: true }).count(), 0)
  await drawer(worker).getByText('私有 · 所属账户 @friend-fixture', { exact: true }).waitFor()
  await btn(drawer(worker), '更新进度').click()
  const prog = panel(worker, '更新进度')
  await prog.locator('[name=progress]').fill('35')
  await prog.locator('[name=note]').fill('仅当前参与者可见的进展')
  await btn(prog, '更新进度').click()
  await prog.waitFor({ state: 'hidden' })
  assert.equal((await api(friendKey, '/tasks/' + t.id)).task.progress, 35)
  assert.deepEqual(errors, [])
  console.log(
    'PASS: 4 isolated Chromium sessions; real account invitation + member creation, private default and public conversion, cross-account claim, live privacy revocation and retained worker progress.',
  )
} finally {
  await browser?.close()
  await mf.dispose()
}
