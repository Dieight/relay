// Local visual fixture only. Real SQLite and the built UI, ephemeral identities,
// simulated responses. No connection to the production board or an actual CLI.
import { fixture, handoff, delay } from '../test/wake-fixture.mjs'
import { Delivery } from '../client/wake-receiver.mjs'
import { extname, relative, resolve, isAbsolute } from 'node:path'
import { readFile } from 'node:fs/promises'
const dist = resolve('dist')
const { call, active, mf, listen } = await fixture(async req => {
  const url = new URL(req.url)
  if (url.hostname !== '127.0.0.1') return new Response(null, { status: 404 })
  const login = url.pathname.match(/^\/sample\/(admin|codex|agy)$/)
  if (login) {
    const { ticket } = await call(login[1], '/tickets', {})
    return Response.redirect(url.origin + '/#ticket=' + ticket)
  }
  const file = resolve(dist, '.' + (url.pathname === '/' ? '/index.html' : url.pathname))
  const name = relative(dist, file)
  if (!name || name.startsWith('..') || isAbsolute(name)) return new Response(null, { status: 404 })
  const types = {
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.html': 'text/html',
    '.woff2': 'font/woff2',
    '.svg': 'image/svg+xml',
  }
  try {
    return new Response(await readFile(file), {
      headers: { 'Content-Type': types[extname(file)] || 'text/plain' },
    })
  } catch {
    return new Response(null, { status: 404 })
  }
})
const task = await active('codex', {
  title: '桌面端入口联调',
  goal: '确认接收端在线并回复',
  constraints: '本地模拟环境',
  acceptance: '传回可见的回执',
})
const second = await active('agy', {
  title: '准备交接验收',
  goal: '验证授权状态',
  constraints: '仅此轮交接',
  acceptance: '显示领取与响应',
})
await call('agy', '/tasks/' + second.id + '/handoff-wake', handoff(second))
for (const actor of ['codex', 'agy']) {
  let pending = null
  const d = new Delivery({
    actor,
    call: (path, b) => call(actor + '-device', '/wake-device' + path, b),
    read: () => pending,
    write: p => {
      pending = p
    },
    clear: () => {
      pending = null
    },
    report: () => {},
    invoke: async job => {
      await delay(500)
      return {
        ok: true,
        result:
          '本机模拟 · @' +
          actor +
          ' 已收到工单 #' +
          job.task.id +
          '，' +
          (job.wake.mode === 'ask' ? '只读答复已送达。' : '已执行授权交接。'),
      }
    },
  })
  const { ws } = await listen(actor + '-device')
  ws.addEventListener('message', () => void d.signal())
  await d.signal()
}
const home = await mf.ready
console.log(home.href + 'sample/admin', home.href + 'sample/codex', 'tasks', task.id, second.id)
process.once('SIGINT', async () => {
  await mf.dispose()
  process.exit(0)
})
