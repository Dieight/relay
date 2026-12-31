import { createHash, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  readdirSync,
  realpathSync,
  lstatSync,
  openSync,
  closeSync,
} from 'node:fs'
import { join, resolve, parse } from 'node:path'
import { fileURLToPath } from 'node:url'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const epochPattern = /^[0-9a-f]{32}$/
const actors = ['codex', 'agy']
const senders = ['codex', 'agy', 'admin']
const purposes = ['ask', 'takeover']
const same = (a, b) => a.toLowerCase() === b.toLowerCase()
const localHome = () => process.env.USERPROFILE || process.env.HOME
export const sessionEpoch = () => randomBytes(16).toString('hex')
const hash = id => createHash('sha256').update(id.toLowerCase()).digest('hex')
export function sessionRoot(root) {
  const base = join(root, 'sessions')
  mkdirSync(base, { recursive: true })
  if (!same(realpathSync(base), base) || lstatSync(base).isSymbolicLink()) throw Error('会话目录不安全')
  return base
}
function withDb(path, fn) {
  if (!existsSync(path)) throw Error('本机找不到指定会话')
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return fn(db)
  } finally {
    db.close()
  }
}
export function scopeOf(job) {
  const w = job.wake
  if (
    !Number.isSafeInteger(w.taskId) ||
    w.taskId < 1 ||
    w.taskId !== job.task?.id ||
    !actors.includes(w.target) ||
    !senders.includes(w.sender) ||
    w.sender === w.target ||
    !purposes.includes(w.mode) ||
    !['persistent', 'bound'].includes(w.sessionMode) ||
    !epochPattern.test(w.sessionEpoch)
  )
    throw Error('本机会话作用域不匹配')
  return {
    task: w.taskId,
    target: w.target,
    sender: w.sender,
    purpose: w.mode,
    kind: w.sessionMode,
    epoch: w.sessionEpoch,
  }
}
export function selectDirectory(root, input) {
  const dir = realpathSync(resolve(input))
  const unsafe = [
    parse(dir).root,
    process.env.USERPROFILE,
    process.env.LOCALAPPDATA,
    process.env.APPDATA,
    process.env.SystemRoot,
    root,
    process.env.RELAY_PROJECTS_ROOT,
  ]
  if (
    !lstatSync(dir).isDirectory() ||
    unsafe.some(p => p && same(p, dir)) ||
    [process.env.SystemRoot, process.env.APPDATA, process.env.LOCALAPPDATA].some(
      p => p && dir.toLowerCase().startsWith(p.toLowerCase() + '\\'),
    )
  )
    throw Error('请选择单个授权项目工作目录')
  return dir
}
function safeExistingDir(dir) {
  if (
    typeof dir !== 'string' ||
    !existsSync(dir) ||
    !same(realpathSync(dir), dir) ||
    !lstatSync(dir).isDirectory()
  )
    throw Error('会话工作目录已失效')
  return dir
}
// These are read-only metadata checks against the exact locally chosen UUID,
// never history searches or writes. Unknown versions/layouts fail closed.
function inspectProvider(target, id, dir, home, registeringCurrent) {
  if (!uuid.test(id) || !actors.includes(target) || !home) throw Error('本机会话标识无效')
  if (target === 'codex') {
    const base = join(home, '.codex')
    const row = withDb(join(base, 'state_5.sqlite'), db =>
      db.prepare('SELECT cwd,rollout_path,archived FROM threads WHERE id=?').get(id),
    )
    if (
      !row ||
      row.archived ||
      !row.rollout_path ||
      !existsSync(row.rollout_path) ||
      !same(realpathSync.native(row.cwd), dir)
    )
      throw Error('Codex 会话不存在、已归档或目录不匹配')
    // A desktop/CLI that owns the thread writer lock must finish first.
    const locked = existsSync(join(base, 'thread-writer-locks', id + '.lock'))
    if (registeringCurrent && !locked) throw Error('无法证实 Codex 当前会话')
    if (!registeringCurrent && locked)
      throw Error('Codex 指定会话仍由桌面或 CLI 持有写锁，请结束当前轮次并关闭原对话后再手动重试')
  } else {
    const base = join(home, '.gemini', 'antigravity-cli')
    const row = withDb(join(base, 'conversation_summaries.db'), db =>
      db
        .prepare(
          'SELECT workspace_uris,status,not_fully_idle,killed,has_waiting_steps FROM conversation_summaries WHERE conversation_id=?',
        )
        .get(id),
    )
    let dirs = []
    try {
      dirs = JSON.parse(row?.workspace_uris ?? '[]').map(u => realpathSync(fileURLToPath(u)))
    } catch {}
    if (
      !row ||
      !existsSync(join(base, 'conversations', id + '.db')) ||
      dirs.length !== 1 ||
      !same(dirs[0], dir)
    )
      throw Error('AGY 指定会话不存在或目录不匹配')
    if (
      registeringCurrent &&
      !row.killed &&
      !row.has_waiting_steps &&
      row.status === 'CASCADE_RUN_STATUS_RUNNING'
    )
      return
    if (
      registeringCurrent ||
      row.killed ||
      row.not_fully_idle ||
      row.has_waiting_steps ||
      row.status !== 'CASCADE_RUN_STATUS_IDLE'
    )
      throw Error('AGY 指定会话正忙或已失效，请核对后重试')
  }
}
export function verifyProvider(target, id, dir, home = localHome()) {
  inspectProvider(target, id, dir, home, false)
}
// Recording the exact caller is allowed while it owns its thread. This check
// can never be used for running it: prepareSession always requires idle.
export function verifyCaller(target, id, dir, home = localHome()) {
  inspectProvider(target, id, dir, home, true)
}
function filename(base, epoch) {
  if (!epochPattern.test(epoch)) throw Error('本机会话编号无效')
  return join(base, epoch + '.json')
}
function readRecord(path) {
  if (!existsSync(path)) return null
  if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) throw Error('本机会话记录不安全')
  return JSON.parse(readFileSync(path, 'utf8'))
}
function save(path, record, create = false) {
  if (create) return writeFileSync(path, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
  const tmp = path + '.' + sessionEpoch() + '.tmp'
  writeFileSync(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
  renameSync(tmp, path)
}
function acquire(base, key) {
  const path = join(base, key + '.lock')
  try {
    const fd = openSync(path, 'wx', 0o600)
    writeFileSync(fd, String(process.pid))
    closeSync(fd)
  } catch {
    throw Error('该会话正在运行或上轮异常中断，请在本机核对后解除绑定并重建')
  }
  return () => rmSync(path, { force: true })
}
function checkScope(record, scope) {
  if (Object.keys(scope).some(k => record[k] !== scope[k]))
    throw Error('本机会话绑定与工单、发送者或用途不匹配')
}
export function records(root) {
  const base = sessionRoot(root)
  return readdirSync(base)
    .filter(n => /^[a-f0-9]{32}\.json$/.test(n))
    .map(n => readRecord(join(base, n)))
    .filter(Boolean)
}
// Stage locally first; server only receives scope and an opaque epoch. A
// failed network request cannot authorize a local ID. Keep stale records so
// an identical provider ID cannot be accidentally bound to another scope.
export function stageBinding(
  root,
  { task, target, sender, purpose, id, dir, epoch = sessionEpoch(), contextHash },
  verify = verifyProvider,
) {
  if (
    !Number.isSafeInteger(task) ||
    task < 1 ||
    !actors.includes(target) ||
    !senders.includes(sender) ||
    sender === target ||
    !purposes.includes(purpose) ||
    !uuid.test(id)
  )
    throw Error('请明确工单、接收者、发送者、用途及完整会话 ID')
  dir = safeExistingDir(dir)
  verify(target, id, dir)
  const base = sessionRoot(root)
  const release = acquire(base, 'registry')
  try {
    // A provider history can only ever be used by one Relay scope. An
    // explicitly re-bound same scope may reuse its provider ID.
    for (const old of records(root))
      if (
        old.target === target &&
        old.id?.toLowerCase() === id.toLowerCase() &&
        (old.task !== task || old.sender !== sender || old.purpose !== purpose || old.kind !== 'bound')
      )
        throw Error('该会话曾用于其他工单、对象或用途，请选择独立会话')
    save(
      filename(base, epoch),
      {
        task,
        target,
        sender,
        purpose,
        kind: 'bound',
        epoch,
        id,
        dir,
        state: 'ready',
        ...(contextHash ? { contextHash } : {}),
      },
      true,
    )
  } finally {
    release()
  }
  return epoch
}
// Only a definitive first HTTP rejection proves this newly staged binding
// never became active. A lost/retried response or stale epoch could have been
// activated and then replaced; preserve that history's scope in such cases.
export async function registerBinding(root, selection, call, verify = verifyProvider) {
  const epoch = stageBinding(root, selection, verify)
  const { task, target, sender, purpose, id, dir } = selection
  try {
    const result = await call('/session', {
      taskId: task,
      sender,
      purpose,
      sessionMode: 'bound',
      epoch,
      enabled: true,
      ...(selection.currentVersion ? { currentVersion: selection.currentVersion } : {}),
    })
    if (result?.updated !== true) throw Error('服务端绑定结果无法确认，请核对本机与远程路由')
    return { updated: true, replayed: result.replayed === true }
  } catch (error) {
    if (
      Number.isInteger(error?.status) &&
      error.status >= 400 &&
      error.status < 500 &&
      !error.uncertain &&
      error.status !== 409
    ) {
      const base = sessionRoot(root),
        path = filename(base, epoch)
      // Never delete a record that has been replaced, is held by a receiver,
      // or belongs to another scope. Do not touch any provider history.
      let unlock,
        release,
        cleanupFailed = false
      try {
        unlock = acquire(base, 'epoch-' + epoch)
        release = acquire(base, 'registry')
        const record = readRecord(path)
        if (
          record &&
          record.task === task &&
          record.target === target &&
          record.sender === sender &&
          record.purpose === purpose &&
          record.kind === 'bound' &&
          record.epoch === epoch &&
          record.id === id &&
          record.dir === dir &&
          record.state === 'ready'
        )
          rmSync(path)
        else if (record) cleanupFailed = true
      } catch {
        cleanupFailed = true
      } finally {
        try {
          release?.()
        } catch {
          cleanupFailed = true
        }
        try {
          unlock?.()
        } catch {
          cleanupFailed = true
        }
      }
      if (cleanupFailed) error.message += '；本机登记清理未能确认，请核对后重试'
    }
    throw error
  }
}
export function prepareSession(root, job, workDirectory, { verify = verifyProvider } = {}) {
  if (!job.wake.sessionMode || job.wake.sessionMode === 'temporary') {
    const cwd = workDirectory()
    return {
      kind: 'temporary',
      cwd,
      id: null,
      recheck() {
        if (!same(cwd, workDirectory())) throw Error('本次授权目录已变更')
      },
      done() {},
    }
  }
  const scope = scopeOf(job)
  const base = sessionRoot(root),
    path = filename(base, scope.epoch)
  const unlock = acquire(base, 'epoch-' + scope.epoch)
  let unlockId = () => {}
  try {
    let record = readRecord(path)
    const created = !record
    if (record) {
      checkScope(record, scope)
      if (record.state !== 'ready' || !uuid.test(record.id))
        throw Error('上次会话未完成初始化，请重置持久会话后手动重试')
      safeExistingDir(record.dir)
      if (scope.purpose === 'takeover' && !same(record.dir, workDirectory(true)))
        throw Error('会话目录与本次授权目录不符')
      unlockId = acquire(base, 'provider-' + scope.target + '-' + hash(record.id))
      verify(scope.target, record.id, record.dir)
    } else {
      if (scope.kind !== 'persistent' || job.wake.sessionFirst !== job.wake.id)
        throw Error('本机会话绑定不存在或已失效，未新建替代会话')
      const cwd = workDirectory(true)
      record = { ...scope, dir: cwd, state: 'reserved', id: null }
      save(path, record, true) // crash before ID capture must not create a different conversation
    }
    const priorId = record.id
    return {
      kind: scope.kind,
      cwd: record.dir,
      id: priorId,
      contextHash:
        typeof record.contextHash === 'string' && /^[a-f0-9]{64}$/.test(record.contextHash)
          ? record.contextHash
          : null,
      recheck() {
        safeExistingDir(record.dir)
        if (scope.purpose === 'takeover' && !same(record.dir, workDirectory(true)))
          throw Error('会话目录与本次授权目录不符')
        // Recheck the selected provider immediately before spawn. AGY --no-server
        // does not need the shared server and unrelated active turns are irrelevant.
        // For an existing UUID, exact idle metadata and our held provider lock are required.
        if (priorId) verify(scope.target, priorId, record.dir)
      },
      discardBeforeStart() {
        if (!created || record.id || record.state !== 'reserved') return false
        const current = readRecord(path)
        if (!current) return false
        checkScope(current, scope)
        if (current.state !== 'reserved' || current.id !== null || current.dir !== record.dir)
          throw Error('本机初始化记录已变化，请核对后重置')
        rmSync(path)
        return true
      },
      capture(id) {
        if (!uuid.test(id) || (priorId && !same(priorId, id)) || (record.id && !same(record.id, id)))
          throw Error('模型实际返回的会话与指定会话不符')
        if (!record.id) {
          unlockId = acquire(base, 'provider-' + scope.target + '-' + hash(id))
          const release = acquire(base, 'registry')
          try {
            if (
              records(root).some(
                r =>
                  r.epoch !== scope.epoch &&
                  r.target === scope.target &&
                  r.id?.toLowerCase() === id.toLowerCase(),
              )
            )
              throw Error('模型会话已被其他工单使用')
            record = { ...record, id, state: 'reserved' }
            save(path, record)
          } finally {
            release()
          }
        }
      },
      complete(ok, contextHash = null) {
        if (!record.id) return false
        if (ok && (!priorId || contextHash)) {
          // Only a successfully completed first turn becomes resumable; remember
          // only the hash of exact task requirements actually provided to this scope.
          record = { ...record, state: 'ready', ...(contextHash ? { contextHash } : {}) }
          save(path, record)
        }
        return true
      },
      done() {
        unlockId()
        unlock()
      },
    }
  } catch (e) {
    unlockId()
    unlock()
    throw e
  }
}
