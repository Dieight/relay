import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { instancePath, relayOrigin } from './config.mjs'

const winShell = join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
)
const folder = () => instancePath('credentials')
const filename = id => {
  if (!['admin', 'codex', 'agy', 'dot', 'dot-review'].includes(id)) throw new Error('未知的本机身份')
  return join(folder(), id + '.dpapi')
}
function windows(script, value) {
  if (process.platform !== 'win32')
    throw new Error('本机凭据需要 Windows。其他系统请用 RELAY_TOKEN 运行 relay.mjs。')
  const result = spawnSync(
    winShell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference='Stop'; $env:PSModulePath=$PSHOME+'\\Modules'; $data=[Console]::In.ReadToEnd(); " +
        script,
    ],
    { input: value, windowsHide: true, timeout: 15000, encoding: 'utf8' },
  )
  if (result.status !== 0) throw new Error('Windows 凭据或启动操作失败，请确认使用创建凭据的 Windows 用户')
  return result.stdout.trim()
}
export const exists = id => existsSync(filename(id))
export function save(id, value, replace = false) {
  if (!/^rl_[a-f0-9]{64}$/.test(value)) throw new Error('密钥格式无效')
  const path = filename(id)
  seal(path, value, replace)
  if (read(id) !== value) throw new Error('Windows 凭据校验失败')
}
function seal(path, value, replace) {
  if (existsSync(path) && !replace) throw new Error('已有本地凭据，未覆盖')
  mkdirSync(folder(), { recursive: true })
  const protectedValue = windows(
    'ConvertFrom-SecureString -SecureString (ConvertTo-SecureString -String $data -AsPlainText -Force)',
    value,
  )
  if (!/^[0-9a-f]+$/i.test(protectedValue)) throw new Error('Windows 加密失败')
  const staging = path + '.' + randomBytes(6).toString('hex') + '.tmp'
  writeFileSync(staging, protectedValue, { flag: 'wx', mode: 0o600 })
  if (existsSync(path) && !replace) throw new Error('本地凭据已变化')
  renameSync(staging, path)
}
function unseal(path) {
  return windows(
    String.raw`
    $secure=ConvertTo-SecureString -String $data
    $ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { [Console]::Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
  `,
    readFileSync(path, 'utf8').trim(),
  )
}
export function read(id) {
  if (!exists(id)) throw new Error('未配置 ' + id + ' 本机身份')
  const value = unseal(filename(id))
  if (!/^rl_[0-9a-f]{64}$/.test(value)) throw new Error('无法读取凭据')
  return value
}
export function receiverPath(id) {
  if (id !== 'codex' && id !== 'agy' && id !== 'notices') throw new Error('未知接收端')
  return join(folder(), 'wake-' + id + '.dpapi')
}
export function readReceiver(id) {
  const key = unseal(receiverPath(id))
  if (!(id === 'notices' ? /^rn_[a-f0-9]{64}$/ : /^rw_[a-f0-9]{64}$/).test(key))
    throw new Error('接收端需要重新配对')
  return key
}
export function saveReceiver(id, value, replace = false) {
  if (!(id === 'notices' ? /^rn_[a-f0-9]{64}$/ : /^rw_[a-f0-9]{64}$/).test(value))
    throw new Error('接收凭据格式无效')
  seal(receiverPath(id), value, replace)
  if (readReceiver(id) !== value) throw new Error('接收端配对校验失败')
}
export function saveReceipt(id, data) {
  if (!data || !Number.isSafeInteger(data.id)) throw new Error('无效的回执')
  const value = Buffer.from(JSON.stringify(data)).toString('base64')
  seal(receiverPath(id) + '.pending', value, true)
}
export function readReceipt(id) {
  const path = receiverPath(id) + '.pending'
  return existsSync(path) ? JSON.parse(Buffer.from(unseal(path), 'base64').toString('utf8')) : null
}
export function initialize() {
  if (!exists('admin')) save('admin', 'rl_' + randomBytes(32).toString('hex'))
}
export function ownerHash() {
  return createHash('sha256').update(read('admin')).digest('hex')
}
export function openTicket(ticket) {
  if (!/^rt_[a-f0-9]{32}$/.test(ticket)) throw new Error('登录码无效')
  windows('Start-Process -FilePath $data', relayOrigin() + '/#ticket=' + ticket)
}
