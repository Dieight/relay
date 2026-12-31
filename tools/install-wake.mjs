import { createHash, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  readFileSync,
  mkdirSync,
  existsSync,
  readdirSync,
  writeFileSync,
  renameSync,
  lstatSync,
  unlinkSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localEntries, commandWrapper, powershellWrapper } from './windows-entry.mjs'

if (process.platform !== 'win32') throw Error('接收端需要 Windows')
const source = fileURLToPath(new URL('../', import.meta.url))
const base = join(process.env.LOCALAPPDATA, 'RelayWorkspace', 'Relay', 'client-releases')
const bin = join(process.env.APPDATA, 'npm')
const same = (x, y) => x.replace(/\r\n/g, '\n') === y.replace(/\r\n/g, '\n')
const specs = localEntries.flatMap(([name, id]) =>
  [
    ['.cmd', commandWrapper],
    ['.ps1', powershellWrapper],
  ].map(([ext, wrapper]) => ({
    name: name + ext,
    path: join(bin, name + ext),
    text: rev => wrapper(process.execPath, join(base, rev), id),
    prior: (rev, data) =>
      same(data, wrapper(process.execPath, join(base, rev), id)) ||
      (ext === '.cmd' && same(data, commandWrapper(process.execPath, join(base, rev), id, true))),
  })),
)
function readEntry(path) {
  let stat
  try {
    stat = lstatSync(path)
  } catch (err) {
    if (err.code === 'ENOENT') return { exists: false, data: '' }
    throw err
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw Error('入口不是普通文件：' + path)
  return { exists: true, data: readFileSync(path, 'utf8') }
}
const matches = (state, exists, data) => state.exists === exists && (!exists || state.data === data)
function expectEntry(path, exists, data) {
  if (!matches(readEntry(path), exists, data)) throw Error('命令已变化，停止覆盖 ' + path)
}
function previousManaged(spec, previous) {
  const rev = previous.match(/[\\/]client-releases[\\/]([a-f0-9]{40})[\\/]/)?.[1]
  return !!rev && spec.prior(rev, previous)
}
function atomicEntry(path, data, existed, previous) {
  expectEntry(path, existed, previous)
  const temp = path + '.' + randomBytes(6).toString('hex') + '.tmp'
  let owned = false
  try {
    writeFileSync(temp, data, { flag: 'wx' })
    owned = true
    expectEntry(path, existed, previous)
    renameSync(temp, path)
    owned = false
  } finally {
    if (owned) {
      // Remove only the unique temporary file made by this attempt, and only
      // if its content is still ours. Do not erase a concurrent editor's data.
      try {
        const state = readEntry(temp)
        if (matches(state, true, data)) unlinkSync(temp)
        else if (state.exists) console.error('保留外部修改的临时文件：' + temp)
      } catch (err) {
        console.error('临时文件清理失败：' + temp + ' (' + err.code + ')')
      }
    }
  }
}
function restoreReceipt(receipt, applied = null) {
  const report = { restored: [], old: [], conflicts: [], failed: [] }
  for (const e of [...receipt.entries].reverse()) {
    const name = basename(e.path)
    try {
      const state = readEntry(e.path)
      if (matches(state, e.existed, e.previous)) {
        report.old.push(name)
        continue
      }
      if (!matches(state, true, e.data) || (applied && !applied.has(e.path))) {
        report.conflicts.push(name)
        continue
      }
      if (e.existed) atomicEntry(e.path, e.previous, true, e.data)
      else {
        expectEntry(e.path, true, e.data)
        unlinkSync(e.path)
      }
      expectEntry(e.path, e.existed, e.previous)
      report.restored.push(name)
    } catch (err) {
      report.failed.push({ entry: name, code: err.code ?? 'changed', message: err.message })
    }
  }
  return report
}
function reportRestore(report, prefix) {
  console.log(prefix + '：' + JSON.stringify(report))
  if (report.conflicts.length || report.failed.length) {
    console.error('部分入口有外部改动或未能恢复；已保留这些文件。请核实后按原备份重复 --restore-entries。')
    return false
  }
  return true
}
function readReceipt(file) {
  const path = resolve(file)
  // Recovery only reads the generated backup under this user's release root.
  const rel = relative(resolve(base), path)
  if (!/^[a-f0-9]{40}[\\/]entry-backup-\d+-[a-f0-9]{8}\.json$/.test(rel))
    throw Error('请选择本机版本目录中的入口回滚备份')
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw Error('入口备份无效')
  const receipt = JSON.parse(readFileSync(path, 'utf8'))
  const rev = rel.split(/[\\/]/)[0]
  if (receipt.revision !== rev || !Array.isArray(receipt.entries) || receipt.entries.length !== specs.length)
    throw Error('入口备份版本或数量不匹配')
  for (const spec of specs) {
    const entries = receipt.entries.filter(e => e?.path === spec.path)
    const e = entries[0]
    if (
      entries.length !== 1 ||
      e.data !== spec.text(rev) ||
      typeof e.existed !== 'boolean' ||
      typeof e.previous !== 'string' ||
      (e.existed ? !previousManaged(spec, e.previous) : e.previous !== '')
    )
      throw Error('入口备份与受管命令不符：' + spec.name)
  }
  return receipt
}
const options = process.argv.slice(2)
if (options[0] === '--restore-entries') {
  if (options.length !== 2) throw Error('请提供入口回滚备份路径')
  process.exit(reportRestore(restoreReceipt(readReceipt(options[1])), '入口恢复结果') ? 0 : 1)
}
if (options.length && (options.length !== 1 || options[0] !== '--check'))
  throw Error('用法：node tools/install-wake.mjs [--check | --restore-entries BACKUP.json]')
const git = (...args) =>
  execFileSync('git', args, { cwd: source, encoding: 'utf8', windowsHide: true }).trim()
const revision = git('rev-parse', 'HEAD')
const dest = join(base, revision)
const check = process.argv.includes('--check')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const sourceFiles = [
  'public/relay.mjs',
  'client/local.mjs',
  'client/config.mjs',
  'client/current-session.mjs',
  'client/vault.mjs',
  'client/wake.mjs',
  'client/notices.mjs',
  'client/wake-model.mjs',
  'client/wake-sessions.mjs',
  'client/wake-receiver.mjs',
]
if (!/^[a-f0-9]{40}$/.test(revision)) throw Error('请从固定提交安装')
for (const path of sourceFiles) {
  if (!check && (git('status', '--porcelain', '--', path) || !git('ls-files', '--', path)))
    throw Error('请先提交客户端文件 ' + path)
}
const dep = 'node_modules/ws'
const expected = JSON.parse(readFileSync(join(source, 'package-lock.json'))).packages[dep].version
if (expected !== JSON.parse(readFileSync(join(source, dep, 'package.json'))).version)
  throw Error('请按锁文件安装 ws')
const dependencyFiles = [
  'package.json',
  'index.js',
  'wrapper.mjs',
  'LICENSE',
  ...readdirSync(join(source, dep, 'lib'))
    .filter(n => n.endsWith('.js'))
    .map(n => 'lib/' + n),
]
const files = [...sourceFiles, ...dependencyFiles.map(p => dep + '/' + p)]
const changes = []
for (const spec of specs) {
  const state = readEntry(spec.path)
  if (state.exists && !previousManaged(spec, state.data)) throw Error('已有非受管命令，未覆盖 ' + spec.path)
  changes.push({ path: spec.path, previous: state.data, data: spec.text(revision), existed: state.exists })
}
const pending = []
for (const file of files) {
  const path = join(dest, file)
  const src = join(source, file)
  if (!lstatSync(src).isFile() || relative(dest, path).startsWith('..')) throw Error('文件不合法')
  // A fresh Windows checkout can have CRLF even when the original worktree
  // has LF. Use the actual committed bytes for a reproducible client release.
  const data = sourceFiles.includes(file)
    ? execFileSync('git', ['cat-file', 'blob', revision + ':' + file], { cwd: source, windowsHide: true })
    : readFileSync(src)
  if (existsSync(path)) {
    if (hash(readFileSync(path)) !== hash(data)) throw Error('已有文件内容不同，停止 ' + file)
  } else pending.push({ path, data })
}
if (!check) {
  for (const { path, data } of pending) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, data, { flag: 'wx' })
    if (hash(readFileSync(path)) !== hash(data)) throw Error('安装校验失败')
  }
  for (const args of [
    ['client/local.mjs', 'codex', '--help'],
    ['client/wake.mjs', '--help'],
  ]) {
    execFileSync(process.execPath, [join(dest, args[0]), ...args.slice(1)], {
      windowsHide: true,
      stdio: 'ignore',
      cwd: dest,
    })
  }
  // Save verbatim prior wrappers before the coordinated cutover. No secrets
  // are stored in wrappers; keep absent files distinct for a safe rollback.
  mkdirSync(bin, { recursive: true })
  const backup = join(dest, 'entry-backup-' + Date.now() + '-' + randomBytes(4).toString('hex') + '.json')
  const receipt = { revision, entries: changes }
  writeFileSync(backup, JSON.stringify(receipt, null, 2), { flag: 'wx' })
  // Re-check all before any switch; each replacement is atomic.
  console.log('入口回滚备份：' + backup)
  const applied = new Set()
  try {
    for (const e of changes) expectEntry(e.path, e.existed, e.previous)
    for (const e of changes)
      if (e.previous !== e.data) {
        atomicEntry(e.path, e.data, e.existed, e.previous)
        applied.add(e.path)
      }
  } catch (err) {
    console.error('安装入口失败：' + (err.code ?? 'changed') + ' ' + err.message)
    const complete = reportRestore(restoreReceipt(receipt, applied), '自动回滚结果')
    console.error((complete ? '已恢复安装前入口。' : '尚有入口需要核实。') + ' 恢复备份：' + backup)
    process.exit(1)
  }
}
console.log(
  (check ? '安装预检通过' : '已安装') +
    ' · ' +
    revision.slice(0, 12) +
    ' · ' +
    localEntries.map(([name]) => name).join(', ') +
    ' (.ps1 + .cmd)',
)
