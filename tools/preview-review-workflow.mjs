import { reviewPreview } from './review-preview-fixture.mjs'
const port = Number(process.argv[2] ?? 8797)
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw Error('Invalid preview port')
const f = await reviewPreview(port)
console.log(
  JSON.stringify({
    home: f.home.href,
    admin: new URL('/preview/admin', f.home).href,
    technical: new URL('/preview/dot-review', f.home).href,
    executor: new URL('/preview/codex', f.home).href,
    tasks: Object.fromEntries(Object.entries(f.tasks).map(([k, v]) => [k, v.id])),
  }),
)
process.once('SIGINT', async () => {
  await f.mf.dispose()
  process.exit(0)
})
