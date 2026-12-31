// A single coordinator owns provider write credentials. This guard is deliberately
// independent of the candidate repository so even a stale branch cannot replace it.
import { mkdir, open, readFile, rename, unlink, appendFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

export class ReleaseFault extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}
export function requireThat(ok, code, message) {
  if (!ok) throw new ReleaseFault(code, message)
}
const checkSha = sha => requireThat(/^[a-f0-9]{40}$/.test(sha), 'commit', '必须指定完整的 Git commit SHA')
const now = () => new Date().toISOString()
async function read(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (e) {
    if (e.code === 'ENOENT') return null
    throw e
  }
}
async function atomic(path, data) {
  const tmp = path + '.' + randomUUID() + '.tmp'
  const file = await open(tmp, 'wx', 0o600)
  try {
    await file.writeFile(JSON.stringify(data, null, 2) + '\n')
    await file.sync()
  } finally {
    await file.close()
  }
  await rename(tmp, path)
}
const same = (a, b) =>
  a?.deployment === b?.deployment && a?.version === b?.version && !!a?.deployment && !!a?.version
export class ReleaseGuard {
  constructor(root, site, provider, git) {
    requireThat(/^[a-z0-9][a-z0-9-]{1,60}$/.test(site), 'site', '未知站点')
    this.dir = join(root, site)
    this.site = site
    this.provider = provider
    this.git = git
    this.lock = join(this.dir, 'lock.json')
    this.receipt = join(this.dir, 'receipt.json')
    this.journal = join(this.dir, 'journal.jsonl')
  }
  async audit(kind, data = {}) {
    // Only identifiers and classified errors, never the raw environment/provider response.
    await appendFile(this.journal, JSON.stringify({ at: now(), site: this.site, kind, ...data }) + '\n', {
      mode: 0o600,
    })
  }
  async status() {
    await mkdir(this.dir, { recursive: true })
    return { site: this.site, lock: await read(this.lock), receipt: await read(this.receipt) }
  }
  async exclusive(action, fn) {
    await mkdir(this.dir, { recursive: true })
    const lock = { id: randomUUID(), action, pid: process.pid, host: hostname(), at: now() }
    let fd
    try {
      fd = await open(this.lock, 'wx', 0o600)
    } catch (e) {
      if (e.code === 'EEXIST')
        throw new ReleaseFault('busy', '同站发布正在进行，或此前异常退出；先查看 status，不自动抢锁')
      throw e
    }
    // A partial lock is intentionally fail-closed, even if writing the owner fails.
    try {
      await fd.writeFile(JSON.stringify(lock, null, 2))
      await fd.sync()
    } finally {
      await fd.close()
    }
    try {
      await this.audit('lock', lock)
      return await fn(lock)
    } finally {
      const owner = await read(this.lock)
      assert.equal(owner?.id, lock.id, '锁所有者变化，停止并保留现场')
      await unlink(this.lock)
      await this.audit('unlock', { id: lock.id })
    }
  }
  async current() {
    const remote = await this.provider.current()
    requireThat(remote?.deployment && remote?.version, 'remote', '无法确认唯一在线部署与版本')
    return remote
  }
  async requireBaseline(expected) {
    const receipt = await read(this.receipt)
    requireThat(receipt?.published, 'baseline', '未初始化发布基线；先由协调者核验并 adopt')
    requireThat(!receipt.pending, 'pending', '有未确认的发布；先 reconcile，禁止再次部署')
    const actual = await this.current()
    requireThat(
      same(actual, receipt.published) && same(actual, expected),
      'stale_remote',
      '线上版本已变化或未匹配预期，禁止覆盖',
    )
    return receipt
  }
  async adopt(commit, expected) {
    checkSha(commit)
    return this.exclusive('adopt', async locker => {
      requireThat(!(await read(this.receipt)), 'baseline', '已有发布基线，禁止重新初始化覆盖')
      const actual = await this.current()
      requireThat(same(actual, expected), 'stale_remote', '当前真实部署与待接管基线不匹配')
      await this.git.commitExists(commit)
      const artifact = await this.provider.verifyBaseline(commit, actual)
      const receipt = {
        published: { commit, deployment: actual.deployment, version: actual.version, at: now(), artifact },
        pending: null,
      }
      await atomic(this.receipt, receipt)
      await this.audit('adopt', { id: locker.id, ...receipt.published })
      return receipt
    })
  }
  async candidate(commit, expected) {
    checkSha(commit)
    const receipt = await this.requireBaseline(expected)
    await this.git.commitExists(commit)
    requireThat(receipt.published.commit !== commit, 'already_deployed', '该 Git 版本已上线；无需重复部署')
    requireThat(
      await this.git.descends(receipt.published.commit, commit),
      'stale_commit',
      '候选不包含当前生产 Git 提交；先合流并重新验收，禁止旧分支覆盖',
    )
    return receipt
  }
  async plan(commit, expected) {
    return this.exclusive('plan', async () => {
      const r = await this.candidate(commit, expected)
      return { published: r.published, candidate: commit, eligible: true }
    })
  }
  async rehearse(commit, expected) {
    return this.exclusive('rehearse', async locker => {
      const receipt = await this.candidate(commit, expected)
      const prepared = await this.provider.prepare(commit, locker.id)
      try {
        await this.provider.dryRun(prepared, commit, locker.id)
        await this.requireBaseline(expected)
        await this.audit('rehearsed', { id: locker.id, commit, base: receipt.published.commit })
        return { candidate: commit, baseline: receipt.published.commit, rehearsed: true }
      } finally {
        await prepared.dispose?.()
      }
    })
  }
  async publish(commit, expected) {
    return this.exclusive('publish', async locker => {
      const receipt = await this.candidate(commit, expected)
      const id = locker.id
      // Preparation tests/builds run before the uncertain remote-operation boundary.
      const prepared = await this.provider.prepare(commit, id)
      try {
        await this.requireBaseline(expected)
        const pending = { id, commit, prior: receipt.published, at: now(), artifact: prepared.artifact }
        await atomic(this.receipt, { ...receipt, pending })
        await this.audit('publish_start', { id, commit })
        try {
          const actual = await this.provider.upload(prepared, commit, id)
          requireThat(!same(actual, receipt.published), 'publish_unchanged', '生产部署未变化')
          await this.provider.verify(prepared, actual, commit, id)
          requireThat(same(await this.current(), actual), 'changed_during_verify', '验收期间生产部署又变化')
          const result = {
            published: {
              commit,
              deployment: actual.deployment,
              version: actual.version,
              at: now(),
              artifact: prepared.artifact,
            },
            pending: null,
          }
          await atomic(this.receipt, result)
          await this.audit('published', { id, ...result.published })
          return result
        } catch (e) {
          await this.audit('uncertain', { id, code: e.code || 'publish_failed' })
          throw new ReleaseFault(
            'pending',
            '发布结果未确认；已保存待核对记录，禁止另一发布。请执行 reconcile：' +
              (e.code || 'publish_failed'),
          )
        }
      } finally {
        await prepared.dispose?.()
      }
    })
  }
  async reconcile(expected, disposition) {
    return this.exclusive('reconcile', async () => {
      const receipt = await read(this.receipt),
        p = receipt?.pending
      requireThat(p, 'pending', '没有待核对的发布')
      const actual = await this.current()
      requireThat(same(actual, expected), 'stale_remote', '当前线上 ID 与待核对凭据不一致')
      // Do not infer successful recovery from a process exit status.
      if (disposition === 'unchanged') {
        requireThat(same(actual, p.prior), 'stale_remote', '线上已变化；不能当作未发布释放')
        await this.provider.verifyBaseline(p.prior.commit, actual, p.prior.artifact)
        await atomic(this.receipt, { published: p.prior, pending: null })
        await this.audit('reconcile_unchanged', { id: p.id })
        return
      }
      requireThat(
        disposition === 'published' && !same(actual, p.prior),
        'reconcile',
        '必须明确选择 unchanged 或 published 并匹配实际线上',
      )
      await this.provider.verifyRecovered(p, actual)
      requireThat(same(await this.current(), actual), 'changed_during_verify', '恢复验收期间线上变化')
      const result = {
        published: {
          commit: p.commit,
          deployment: actual.deployment,
          version: actual.version,
          at: now(),
          artifact: p.artifact,
        },
        pending: null,
      }
      await atomic(this.receipt, result)
      await this.audit('reconcile_published', { id: p.id, ...result.published })
      return result
    })
  }
  async breakLock(id) {
    // Crash recovery is never a lease timeout. An active or inaccessible process is not breakable.
    const lock = await read(this.lock)
    requireThat(
      lock?.id === id && lock.host === hostname() && Number.isSafeInteger(lock.pid),
      'lock',
      '锁记录不匹配；需在原协调机人工核实',
    )
    let terminated = false
    try {
      process.kill(lock.pid, 0)
    } catch (e) {
      if (e.code === 'ESRCH') terminated = true
      else throw e
    }
    requireThat(terminated, 'busy', '锁的进程仍在运行，不能解锁')
    // Only the coordinator performs break-lock after explicitly checking its former child process.
    // Serialize multiple recovery commands on a separate recovery mutex.
    const recovery = this.lock + '.recover'
    const fd = await open(recovery, 'wx', 0o600)
    try {
      requireThat((await read(this.lock))?.id === id, 'lock', '锁已经变化')
      await unlink(this.lock)
      await this.audit('crash_unlock', { id })
    } finally {
      await fd.close()
      await unlink(recovery)
    }
  }
}
