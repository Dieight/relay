// Run once from an reviewed, committed coordinator revision on the designated Windows host.
import { mkdir, copyFile, writeFile, readFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { resolve, join, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { validateTarget } from './cloudflare.mjs'
const source = resolve(dirname(import.meta.filename), '../..')
const root = join(process.env.LOCALAPPDATA ?? '', 'RelayWorkspace', 'Release')
if (process.platform !== 'win32' || !process.env.LOCALAPPDATA || !process.env.COMPUTERNAME)
  throw Error('安装限指定 Windows 协调机')
function git(...args) {
  const r = spawnSync('git', args, { cwd: source, encoding: 'utf8', windowsHide: true })
  if (r.status !== 0) throw Error('Git 校验失败')
  return r.stdout.trim()
}
if (git('status', '--porcelain')) throw Error('协调器须来自已经验收、并提交的干净源码')
const common = git('rev-parse', '--path-format=absolute', '--git-common-dir')
const repo = resolve(common, '..')
const cfg = JSON.parse(await readFile(join(source, 'wrangler.jsonc'), 'utf8'))
const target = validateTarget({
  hostname: cfg.vars?.RELAY_HOST,
  zone: process.env.RELAY_ZONE,
  worker: cfg.name,
})
if (
  target.hostname.endsWith('.invalid') ||
  cfg.routes?.length !== 1 ||
  cfg.routes[0].pattern !== target.hostname ||
  cfg.routes[0].custom_domain !== true
)
  throw Error(
    'Configure your own hostname, zone (RELAY_ZONE), and Worker before installing the release coordinator',
  )
const bin = join(root, 'bin')
await mkdir(bin, { recursive: true })
// No in-place replacement. A future broker upgrade is a separate operation after all locks
// and pending releases have been reconciled.
for (const file of ['broker.mjs', 'guard.mjs', 'cloudflare.mjs'])
  await copyFile(join(source, 'tools', 'release', file), join(bin, file), constants.COPYFILE_EXCL)
for (const file of ['vault.mjs', 'config.mjs'])
  await copyFile(join(source, 'client', file), join(bin, file), constants.COPYFILE_EXCL)
await writeFile(
  join(root, 'policy.json'),
  JSON.stringify(
    {
      site: 'relay',
      host: process.env.COMPUTERNAME,
      repo,
      target,
      coordinatorCommit: git('rev-parse', 'HEAD'),
    },
    null,
    2,
  ),
  { flag: 'wx' },
)
const launcher = join(root, 'relay-release.cmd')
await writeFile(launcher, '@echo off\r\nnode "%~dp0bin\\broker.mjs" %*\r\n', { flag: 'wx' })
console.log('唯一发布入口：' + launcher)
