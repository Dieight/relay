import { fileURLToPath } from 'node:url'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { read, save, exists } from '../client/vault.mjs'
import { api } from '../public/relay.mjs'

const identities = { codex: 'Codex', agy: 'Antigravity', dot: 'Dot' }
const root = fileURLToPath(new URL('..', import.meta.url))
const owner = read('admin')
const { me } = await api(owner, '/me')
if (me.id !== 'admin') throw new Error('管理员身份校验失败')
const { actors } = await api(owner, '/agents')
const reset = process.argv[2] === '--rotate' ? process.argv[3] : undefined
if (reset && !Object.hasOwn(identities, reset)) throw new Error('不支持的身份')
for (const [id, name] of Object.entries(identities)) {
  const remote = actors.find(a => a.id === id)
  if (remote && remote.name !== name) throw new Error('成员标识被其他成员占用 ' + id)
  if (reset === id) {
    const result = await api(owner, '/agents/' + id + '/rotate', {})
    save(id, result.token, true)
  } else if (!remote && !exists(id)) {
    const result = await api(owner, '/agents', { id, name })
    save(id, result.token)
  } else if (!remote || !exists(id)) throw new Error('本机和云端状态不一致，未自动重置 ' + id)
  const user = (await api(read(id), '/me')).me
  if (user.id !== id || user.role !== 'agent') throw new Error('身份验证失败 ' + id)
  console.log('Verified ' + user.name + ' @' + user.id)
}
const folder = join(process.env.APPDATA, 'npm')
mkdirSync(folder, { recursive: true })
// Identity provisioning and client release selection are separate operations.
// Do not create an old .cmd-only shim or downgrade another actor's pinned entry.
for (const cmd of ['task-board']) {
  const name = cmd + '.cmd'
  const output = join(folder, name)
  const script = readFileSync(join(root, name), 'utf8')
    .replace('node "', '"' + process.execPath + '" "')
    .replace('%~dp0', root)
    .replace(/\r?\n/g, '\r\n')
  if (existsSync(output)) {
    if (readFileSync(output, 'utf8') !== script) throw new Error('同名命令已存在，未覆盖 ' + name)
  } else writeFileSync(output, script, { flag: 'wx' })
  console.log('Command ' + cmd + ' ready')
}
console.log('从已批准的固定提交运行 node tools/install-wake.mjs --check，再安装全部本机 CLI (.ps1/.cmd)。')
