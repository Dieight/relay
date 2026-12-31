// All production publishes are routed through the fixed coordinator; this branch never
// loads a production credential or calls Wrangler deploy itself.
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
const broker = join(process.env.LOCALAPPDATA || '', 'RelayWorkspace', 'Release', 'bin', 'broker.mjs')
if (!existsSync(broker)) throw Error('发布协调器尚未安装：请查阅 docs/production-release.md')
const r = spawnSync(process.execPath, [broker, ...process.argv.slice(2)], {
  stdio: 'inherit',
  windowsHide: true,
})
process.exitCode = r.status ?? 1
