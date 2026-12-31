import { check, field, changeTask, admin, type Actor, type Task, type Input } from '../shared/model.ts'
import {
  canTakeOver,
  canStartDirected,
  isWakeAgent,
  wakeActor,
  wakeOpen,
  wakeTask,
  type WakeAgent,
  type Wake,
  type WakeState,
  type GrantInfo,
  isSessionMode,
} from '../shared/wake.ts'
import type { Query, Store, Command } from './store.ts'
import { autoContinuation } from '../shared/review-workflow.ts'
import { feedback, specification } from './compact.ts'

type Row = Record<string, string | number | null>
const minute = 60_000
const queueTime = 15 * minute
const maxGrant = 2 * 60 * minute
const closed = '工单、权限或接收端已变更，请重新核对'
const liveStates = "('waiting','queued','running')"
const readJob = (row: Row) => JSON.parse(String(row.doc)) as Wake
const readGrant = (r: Row): GrantInfo => ({
  from: String(r.sender),
  to: r.target as WakeAgent,
  version: Number(r.version),
  expiresAt: Number(r.expires),
})
const privateValue =
  /\b(?:r[ltw]_[a-f0-9]{32,64}|ghp_[\w-]{24,}|sk-(?:proj-)?[\w-]{24,})\b|-----BEGIN (?:\w+ )?PRIVATE KEY-----/i
function content(input: unknown, limit: number) {
  const value = field(input, '唤醒内容', limit, true)
  check(!privateValue.test(value), '请移除密钥、接收凭据或一次性登录码')
  return value
}
function assertVersion(task: Task, version: unknown) {
  check(Number.isSafeInteger(version), '请提供当前工单版本', 428, 'version_required')
  check(version === task.version, '工单已变化，请重新读取', 409, 'stale')
}
function canRead(w: Wake, me: Actor) {
  return wakeActor(me) && (me.role === 'admin' || me.id === w.sender || me.id === w.target)
}
export class WakeStore {
  private readonly db: Query
  private readonly store: Store
  constructor(db: Query, store: Store) {
    this.db = db
    this.store = store
    db(`CREATE TABLE IF NOT EXISTS wake_devices(
      actor TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, generation INTEGER NOT NULL,
      paired INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 0)`)
    db(`CREATE TABLE IF NOT EXISTS wake_grants(
      task INTEGER PRIMARY KEY,version INTEGER NOT NULL,sender TEXT NOT NULL,target TEXT NOT NULL,expires INTEGER NOT NULL)`)
    db(`CREATE TABLE IF NOT EXISTS wake_jobs(
      id INTEGER PRIMARY KEY AUTOINCREMENT,task INTEGER NOT NULL,sender TEXT NOT NULL,target TEXT NOT NULL,
      state TEXT NOT NULL,created INTEGER NOT NULL,expires INTEGER NOT NULL,run TEXT,doc TEXT NOT NULL)`)
    db('CREATE INDEX IF NOT EXISTS wake_task ON wake_jobs(task,id)')
    db('CREATE INDEX IF NOT EXISTS wake_delivery ON wake_jobs(target,state,id)')
    db('CREATE INDEX IF NOT EXISTS wake_limit ON wake_jobs(target,created)')
    db('CREATE INDEX IF NOT EXISTS wake_expiry ON wake_jobs(expires)')
    db(`CREATE TABLE IF NOT EXISTS wake_sessions(
      task INTEGER NOT NULL,target TEXT NOT NULL,sender TEXT NOT NULL,purpose TEXT NOT NULL,
      kind TEXT NOT NULL,epoch TEXT NOT NULL,first INTEGER,expires INTEGER,
      PRIMARY KEY(task,target,sender,purpose,kind))`)
    db('CREATE TABLE IF NOT EXISTS wake_session_epochs(epoch TEXT PRIMARY KEY)')
    db('CREATE TABLE IF NOT EXISTS wake_compact_epochs(epoch TEXT PRIMARY KEY)')
    db(
      'CREATE TABLE IF NOT EXISTS wake_review_routes(task INTEGER PRIMARY KEY,owner TEXT NOT NULL,round INTEGER NOT NULL,epoch TEXT NOT NULL)',
    )
  }
  private actor(id: string) {
    const a = this.store.actor(id)
    check(a && wakeActor(a), '该身份不能使用本机唤醒', 403, 'wake_forbidden')
    return a
  }
  private notify(...ids: string[]) {
    this.store.bump(
      [...new Set([admin.id, ...ids])]
        .map(id => this.store.actor(id))
        .filter((a): a is Actor => !!a && wakeActor(a)),
    )
  }
  private signal(target: string) {
    this.db('UPDATE wake_devices SET revision=revision+1 WHERE actor=?', target)
  }
  pair(me: Actor, digest: string, now: number, replace: boolean) {
    check(
      wakeActor(me) && isWakeAgent(me.id) && me.role === 'agent',
      '只允许指定 Agent 配对自己的接收端',
      403,
      'wake_forbidden',
    )
    if (this.paired(me.id)) {
      check(replace, '已有接收端。要更换请明确指定替换', 409, 'already_paired')
      this.revoke(me.id, now)
    }
    const generation = this.db('SELECT generation FROM agents WHERE id=?', me.id)[0].generation
    this.db(
      'INSERT OR REPLACE INTO wake_devices(actor,digest,generation,paired) VALUES (?,?,?,?)',
      me.id,
      digest,
      generation,
      now,
    )
    this.notify('codex', 'agy')
    return { actor: me.id, pairedAt: now }
  }
  private paired(id: string) {
    return !!this.db(
      'SELECT 1 FROM wake_devices d JOIN agents a ON d.actor=a.id AND d.generation=a.generation WHERE a.active=1 AND d.actor=?',
      id,
    ).length
  }
  receiver(digest: string) {
    const d = this.db(
      'SELECT d.actor,d.revision FROM wake_devices d JOIN agents a ON a.id=d.actor AND a.generation=d.generation WHERE a.active=1 AND d.digest=?',
      digest,
    )[0]
    if (!d) return null
    const actor = this.store.actor(String(d.actor))
    return actor && wakeActor(actor) && isWakeAgent(actor.id) ? { actor, revision: Number(d.revision) } : null
  }
  revoke(id: string, now: number) {
    if (!isWakeAgent(id)) return
    this.db('DELETE FROM wake_devices WHERE actor=?', id)
    this.db('DELETE FROM wake_grants WHERE sender=? OR target=?', id, id)
    this.db('DELETE FROM wake_sessions WHERE sender=? OR target=?', id, id)
    for (const r of this.db(
      'SELECT doc FROM wake_jobs WHERE (sender=? OR target=?) AND state IN ' + liveStates,
      id,
      id,
    ))
      this.end(readJob(r), 'cancelled', closed, now)
    // A rotated/unpaired receiver may not inherit old automatic authority.
    for (const row of this.db(
      "SELECT id FROM tasks WHERE archived=0 AND json_extract(doc,'$.continuationGrant.owner')=?",
      id,
    )) {
      const task = this.store.task(Number(row.id), admin)
      this.store.save(
        changeTask(
          task,
          'continuationauthorize',
          { version: task.version, enabled: false },
          admin,
          this.store.actors(),
          now,
        ),
        'continuationauthorize',
        admin,
      )
    }
    this.notify('codex', 'agy')
  }
  private save(w: Wake) {
    this.db(
      'UPDATE wake_jobs SET doc=?,state=?,expires=? WHERE id=?',
      JSON.stringify(w),
      w.state,
      w.expiresAt,
      w.id,
    )
    this.notify(w.sender, w.target)
    this.signal(w.target)
    return w
  }
  private clearUnusedFirst(w: Wake, now: number) {
    // Only a provably never-launched first run can retire its own generation.
    // Keep the tombstone and never touch a newer replacement or an initialized history.
    if (w.sessionMode !== 'persistent' || w.sessionFirst !== w.id || !w.sessionEpoch) return false
    const slot = this.session(w.taskId, w.target, w.sender, w.mode, 'persistent', now)
    if (slot?.epoch !== w.sessionEpoch || Number(slot.first) !== w.id) return false
    this.db(
      'DELETE FROM wake_sessions WHERE task=? AND target=? AND sender=? AND purpose=? AND kind=? AND epoch=? AND first=?',
      w.taskId,
      w.target,
      w.sender,
      w.mode,
      'persistent',
      w.sessionEpoch,
      w.id,
    )
    // A successor may have been queued after an expired run but before a late
    // definite not-started receipt. It must not launch against the retired route.
    for (const row of this.db(
      'SELECT doc FROM wake_jobs WHERE task=? AND target=? AND sender=? AND state IN ' + liveStates,
      w.taskId,
      w.target,
      w.sender,
    )) {
      const other = readJob(row)
      if (other.id !== w.id && other.sessionEpoch === w.sessionEpoch)
        this.end(other, 'cancelled', '首次持久会话未启动，请重新发送', now)
    }
    return true
  }
  private end(w: Wake, state: WakeState, result: string, now: number, notStarted = false) {
    if (w.directedStart && w.state === 'queued')
      this.db(
        'DELETE FROM wake_grants WHERE task=? AND version=? AND sender=? AND target=?',
        w.taskId,
        w.version,
        w.sender,
        w.target,
      )
    if (w.state === 'waiting' || w.state === 'queued' || notStarted) this.clearUnusedFirst(w, now)
    return this.save({ ...w, state, result, updatedAt: now })
  }
  private expire(now: number) {
    for (const r of this.db('SELECT doc FROM wake_jobs WHERE expires<=? AND state IN ' + liveStates, now)) {
      const w = readJob(r)
      this.end(
        w,
        'expired',
        w.state === 'running' ? '未按时收到回执，请核对现场后再操作' : '超过等待时间，未启动模型',
        now,
      )
      if (w.continuation && w.state === 'running' && w.claimVersion) {
        const actor = this.store.actor(w.target)
        if (actor?.active) {
          try {
            const t = this.store.task(w.taskId, actor)
            if (
              t.stage === 'active' &&
              t.owner === actor.id &&
              t.version === w.claimVersion &&
              t.reviewContinuation?.state === 'running'
            )
              this.store.save(
                changeTask(
                  t,
                  'block',
                  { version: t.version, note: '自动接续未按时收到回执，须核对现场后再继续；不会自动重做。' },
                  actor,
                  this.store.actors(),
                  now,
                ),
                'block',
                actor,
              )
          } catch {
            /* A concurrent visibility/ownership change already invalidated the job. */
          }
        }
      }
    }
    for (const slot of this.db('SELECT * FROM wake_sessions WHERE expires<=?', now))
      this.removeSession(
        Number(slot.task),
        String(slot.target),
        String(slot.sender),
        String(slot.purpose),
        String(slot.kind),
        now,
      )
    this.db('DELETE FROM wake_grants WHERE expires<=?', now)
    this.db('DELETE FROM wake_jobs WHERE expires<?', now - 30 * 24 * 60 * minute)
  }
  // A lifecycle change invalidates stale authorizations and any delivery which
  // has not begun. Only an actual directed handoff may carry preapproval over.
  changed(task: Task, previous: Task | null, action: string) {
    // Preserve only explicitly authorized original execution routes during the review gate.
    // An ordinary review still cannot launch a wake; ask routes are retired as before.
    if (!wakeOpen(task)) {
      if (
        wakeTask(task) &&
        !task.archived &&
        task.stage === 'review' &&
        task.owner &&
        task.continuationGrant?.owner === task.owner &&
        task.continuationGrant.expiresAt > task.updatedAt &&
        task.continuationGrant.remaining > 0
      )
        this.db(
          "DELETE FROM wake_sessions WHERE task=? AND (target!=? OR purpose!='takeover')",
          task.id,
          task.owner,
        )
      else this.db('DELETE FROM wake_sessions WHERE task=?', task.id)
    }
    if (previous?.continuationGrant && !task.continuationGrant && !['handoff', 'claim'].includes(action))
      this.db(
        "DELETE FROM wake_sessions WHERE task=? AND target=? AND purpose='takeover'",
        task.id,
        previous.continuationGrant.owner,
      )
    if (task.stage === 'review' && ['submit', 'complete'].includes(action)) {
      this.db('DELETE FROM wake_review_routes WHERE task=?', task.id)
      const slot = this.eligibleContinuationSlot(task, task.updatedAt)
      if (slot && task.continuationGrant?.owner === task.owner && task.review)
        this.db(
          'INSERT INTO wake_review_routes VALUES(?,?,?,?)',
          task.id,
          task.owner!,
          task.review.round,
          String(slot.epoch),
        )
    }
    if (
      !wakeTask(task) ||
      task.archived ||
      task.stage === 'done' ||
      !task.owner ||
      (previous && previous.owner !== task.owner)
    )
      this.db('DELETE FROM wake_review_routes WHERE task=?', task.id)
    const grant = this.grant(task.id, task.updatedAt)
    if (grant) {
      if (
        action === 'handoff' &&
        grant.version === previous?.version &&
        canTakeOver(task, grant.from, grant.to)
      )
        this.db('UPDATE wake_grants SET version=? WHERE task=?', task.version, task.id)
      else this.db('DELETE FROM wake_grants WHERE task=?', task.id)
    }
    for (const row of this.db('SELECT doc FROM wake_jobs WHERE task=? AND state IN ' + liveStates, task.id)) {
      const job = readJob(row)
      if (job.continuation && job.state === 'running') {
        const c = task.reviewContinuation,
          g = task.continuationGrant
        if (
          wakeOpen(task) &&
          task.stage === 'active' &&
          task.owner === job.target &&
          c?.state === 'running' &&
          c.returnVersion === job.continuation.returnVersion &&
          g?.owner === job.target &&
          g.expiresAt > task.updatedAt &&
          g.expiresAt === job.continuation.grantExpiresAt
        )
          continue
        this.end(job, 'cancelled', '接续授权或轮次已变化', task.updatedAt)
        continue
      }
      if (
        job.state === 'running' &&
        wakeOpen(task) &&
        (!job.directedStart || job.claimVersion === task.version) &&
        (job.mode === 'ask' || (task.owner === job.target && task.stage === 'active'))
      )
        continue
      this.end(job, 'cancelled', closed, task.updatedAt)
    }
    if (task.owner && isWakeAgent(task.owner) && autoContinuation(task, task.updatedAt))
      this.signal(task.owner)
  }
  private grant(taskId: number, now: number) {
    const row = this.db('SELECT * FROM wake_grants WHERE task=? AND expires>?', taskId, now)[0]
    return row ? readGrant(row) : null
  }
  authorize(task: Task, body: Input, me: Actor, now: number) {
    check(me.role === 'admin', '只有工作区管理员能授权接手', 403, 'admin_only')
    assertVersion(task, body.version)
    check(wakeOpen(task), '工单已关闭或不可用', 409, 'wrong_stage')
    const from = task.stage === 'handoff' ? task.handoff?.from : task.owner
    check(
      isWakeAgent(from) && ['active', 'blocked', 'handoff'].includes(task.stage),
      '当前没有可交接的执行者',
      409,
      'wrong_stage',
    )
    const to = body.to
    check(
      isWakeAgent(to) && from !== to && (task.stage !== 'handoff' || canTakeOver(task, from, to)),
      '请指定交接的另一方',
    )
    this.actor(from)
    this.actor(to)
    check(typeof body.enabled === 'boolean', '请明确是否授权')
    const enabled = body.enabled
    const expiresAt = now + maxGrant
    if (enabled)
      this.db(
        'INSERT OR REPLACE INTO wake_grants VALUES (?,?,?,?,?)',
        task.id,
        task.version,
        from,
        to,
        expiresAt,
      )
    else this.db('DELETE FROM wake_grants WHERE task=?', task.id)
    for (const row of this.db(
      "SELECT doc FROM wake_jobs WHERE task=? AND target=? AND state IN ('waiting','queued')",
      task.id,
      to,
    )) {
      const job = readJob(row)
      if (job.mode !== 'takeover' || job.sender !== from || job.version !== task.version) continue
      if (enabled) this.save({ ...job, state: 'queued', updatedAt: now })
      else this.end(job, 'cancelled', '管理员已撤销授权', now)
    }
    this.notify(from, to)
    return { grant: this.grant(task.id, now) }
  }
  private session(task: number, target: string, sender: string, purpose: string, kind: string, now: number) {
    return (
      this.db(
        'SELECT * FROM wake_sessions WHERE task=? AND target=? AND sender=? AND purpose=? AND kind=? AND (expires IS NULL OR expires>?)',
        task,
        target,
        sender,
        purpose,
        kind,
        now,
      )[0] ?? null
    )
  }
  private removeSession(
    task: number,
    target: string,
    sender: string,
    purpose: string,
    kind: string,
    now: number,
  ) {
    this.db(
      'DELETE FROM wake_sessions WHERE task=? AND target=? AND sender=? AND purpose=? AND kind=?',
      task,
      target,
      sender,
      purpose,
      kind,
    )
    for (const row of this.db(
      'SELECT doc FROM wake_jobs WHERE task=? AND target=? AND sender=? AND state IN ' + liveStates,
      task,
      target,
      sender,
    )) {
      const job = readJob(row)
      if (job.mode === purpose && job.sessionMode === kind)
        this.end(job, 'cancelled', '会话绑定已撤销或重置', now)
    }
    this.notify(sender, target)
    this.signal(target)
  }
  private sessionFields(body: Input) {
    const purpose = body.purpose
    const kind = body.sessionMode
    check(purpose === 'ask' || purpose === 'takeover', '请指定问答或接手用途')
    check(kind === 'persistent' || kind === 'bound', '请指定持久或绑定会话')
    return { purpose, kind }
  }
  private configureSession(body: Input, me: Actor, now: number) {
    const id = body.taskId
    check(Number.isSafeInteger(id) && Number(id) > 0, '工单编号错误')
    const task = this.store.task(Number(id), me)
    check(
      (wakeOpen(task) ||
        (wakeTask(task) &&
          !task.archived &&
          task.stage === 'review' &&
          task.owner === me.id &&
          task.continuationGrant?.owner === me.id &&
          task.continuationGrant.expiresAt > now)) &&
        isWakeAgent(me.id),
      '工单不可绑定',
      403,
      'wake_forbidden',
    )
    const sender = body.sender
    check(typeof sender === 'string' && sender !== me.id, '请选择另一位发起人')
    this.actor(sender)
    const { purpose, kind } = this.sessionFields(body)
    check(
      task.stage !== 'review' || purpose === 'takeover',
      '审核期间只维护已授权的原执行会话',
      403,
      'wake_forbidden',
    )
    const enabled = body.enabled
    check(kind === 'bound' && typeof enabled === 'boolean', '仅本机可设置已有会话')
    const current = this.session(task.id, me.id, sender, purpose, kind, now)
    if (enabled) {
      if ('currentVersion' in body) {
        assertVersion(task, body.currentVersion)
        check(
          sender === admin.id &&
            purpose === 'takeover' &&
            task.owner === me.id &&
            ['active', 'blocked'].includes(task.stage) &&
            !this.db(
              "SELECT 1 FROM wake_sessions WHERE task=? AND target=? AND purpose='takeover' AND epoch!=? AND (expires IS NULL OR expires>?)",
              task.id,
              me.id,
              String(body.epoch),
              now,
            ).length,
          '原执行路由或负责人已变化，未覆盖原会话',
          409,
          'session_exists',
        )
      }
      check(typeof body.epoch === 'string' && /^[a-f0-9]{32}$/.test(body.epoch), '绑定编号错误')
      if (this.db('SELECT 1 FROM wake_session_epochs WHERE epoch=?', body.epoch).length) {
        check(current?.epoch === body.epoch, '该绑定已撤销或替换，请重新绑定', 409, 'stale')
        return { updated: true, replayed: true }
      }
      this.db('INSERT INTO wake_session_epochs VALUES(?)', body.epoch)
      if ('currentVersion' in body) this.db('INSERT INTO wake_compact_epochs VALUES(?)', body.epoch)
      // Local registration is staged first. A delayed retry of a replaced
      // epoch cannot revive the old binding.
      this.removeSession(task.id, me.id, sender, purpose, kind, now)
      this.db(
        'INSERT INTO wake_sessions VALUES(?,?,?,?,?,?,NULL,?)',
        task.id,
        me.id,
        sender,
        purpose,
        kind,
        body.epoch,
        now + 24 * 60 * minute,
      )
      // Only a new explicit local registration in a returned round may replace its snapshot.
      if (
        task.stage === 'active' &&
        task.reviewContinuation?.state === 'pending' &&
        task.reviewContinuation.owner === me.id &&
        purpose === 'takeover' &&
        autoContinuation(task, now) &&
        this.eligibleContinuationSlot(task, now)?.epoch === body.epoch
      )
        this.db(
          'INSERT OR REPLACE INTO wake_review_routes VALUES(?,?,?,?)',
          task.id,
          me.id,
          task.reviewContinuation.round,
          body.epoch,
        )
    } else {
      if (!current) return { updated: true, replayed: true }
      check(body.epoch === current.epoch, '会话绑定已更换，请重新读取', 409, 'stale')
      this.removeSession(task.id, me.id, sender, purpose, kind, now)
    }
    this.notify(sender, me.id)
    return { updated: true }
  }
  request(task: Task, body: Input, me: Actor, now: number, directed = false) {
    assertVersion(task, body.version)
    check(wakeActor(me) && wakeTask(task), '仅工作区内的私有工单支持唤醒', 403, 'wake_forbidden')
    check(wakeOpen(task), '审核、完成或归档后不能发起唤醒', 409, 'wrong_stage')
    const target = body.to
    check(isWakeAgent(target) && target !== me.id, '请指定另一位已支持的 Agent')
    this.actor(target)
    check(this.paired(target), '对方尚未配对本机接收端', 409, 'not_paired')
    const mode = body.mode ?? 'ask'
    check(mode === 'ask' || mode === 'takeover', '不支持的唤醒类型')
    const sessionMode = body.sessionMode ?? 'temporary'
    check(isSessionMode(sessionMode), '不支持的会话模式')
    check(!('sessionId' in body || 'sessionEpoch' in body || 'cwd' in body), '会话标识和目录只允许本机设置')
    let slot =
      sessionMode === 'temporary' ? null : this.session(task.id, target, me.id, mode, sessionMode, now)
    const text = content(body.text, 1200)
    let state: WakeState = 'queued'
    if (mode === 'takeover') {
      check(
        directed ? canStartDirected(task, me.id, target) : canTakeOver(task, me.id, target),
        '仅本次定向交接的发起者可请求执行',
        409,
        'handoff_required',
      )
      const grant = this.grant(task.id, now)
      if (grant?.version !== task.version || grant.from !== me.id || grant.to !== target) state = 'waiting'
    }
    if (sessionMode === 'bound') check(slot, '未绑定或已过期，请在本机绑定指定会话', 409, 'session_unbound')
    check(
      !this.db(
        'SELECT 1 FROM wake_jobs WHERE task=? AND target=? AND state IN ' + liveStates,
        task.id,
        target,
      ).length,
      '已有同一工单的请求待处理，请查看回执',
      409,
      'busy',
    )
    const counts = this.db(
      'SELECT count(*) AS total, sum(created>?) AS recent FROM wake_jobs WHERE target=? AND created>?',
      now - 10 * minute,
      target,
      now - 300 * minute,
    )[0]
    check(
      Number(counts.total) < 20 && Number(counts.recent) < 6,
      '目标已达到唤醒次数限制，请稍后再试',
      429,
      'wake_limit',
    )
    const expiresAt =
      mode === 'takeover' && state === 'queued'
        ? Math.min(now + queueTime, this.grant(task.id, now)!.expiresAt)
        : now + queueTime
    const row = this.db(
      "INSERT INTO wake_jobs(task,sender,target,state,created,expires,doc) VALUES (?,?,?,?,?,?,'{}') RETURNING id",
      task.id,
      me.id,
      target,
      state,
      now,
      expiresAt,
    )[0]
    if (sessionMode === 'persistent' && !slot) {
      const epoch = crypto.randomUUID().replace(/-/g, '')
      this.db('INSERT INTO wake_session_epochs VALUES(?)', epoch)
      if (directed) this.db('INSERT INTO wake_compact_epochs VALUES(?)', epoch)
      this.db(
        'INSERT INTO wake_sessions VALUES (?,?,?,?,?,?,?,NULL)',
        task.id,
        target,
        me.id,
        mode,
        sessionMode,
        epoch,
        Number(row.id),
      )
      slot = this.session(task.id, target, me.id, mode, sessionMode, now)
    }
    const wake = this.save({
      id: Number(row.id),
      taskId: task.id,
      version: task.version,
      sender: me.id,
      target,
      mode,
      ...(directed ? { directedStart: true as const } : {}),
      sessionMode,
      ...(slot
        ? {
            sessionEpoch: String(slot.epoch),
            ...(slot.first == null ? {} : { sessionFirst: Number(slot.first) }),
          }
        : {}),
      state,
      text,
      createdAt: now,
      updatedAt: now,
      expiresAt,
      result: '',
      claimVersion: null,
    })
    return { wake }
  }
  private get(id: number) {
    const row = this.db('SELECT doc FROM wake_jobs WHERE id=?', id)[0]
    check(row, '找不到该唤醒请求', 404, 'not_found')
    return readJob(row)
  }
  visible(id: number, me: Actor, now: number) {
    this.expire(now)
    const job = this.get(id)
    check(canRead(job, me) && wakeTask(this.store.task(job.taskId, me)), '找不到该唤醒请求', 404, 'not_found')
    return job
  }
  read(cmd: Command, me: Actor, now: number) {
    const single = cmd.path.match(/^\/wakes\/([1-9]\d{0,14})$/)
    if (single) return { wake: this.visible(Number(single[1]), me, now) }
    const list = cmd.path.match(/^\/tasks\/([1-9]\d{0,14})\/wakes$/)
    if (!list) return null
    const task = this.store.task(Number(list[1]), me)
    check(wakeTask(task) && wakeActor(me), '本工单无法使用唤醒', 403, 'wake_forbidden')
    this.expire(now)
    const before = cmd.params.get('before') ?? String(Number.MAX_SAFE_INTEGER)
    check(/^[1-9]\d{0,15}$/.test(before) && Number.isSafeInteger(Number(before)), '分页参数错误')
    const rows = this.db(
      'SELECT doc FROM wake_jobs WHERE task=? AND id<? AND (?=1 OR sender=? OR target=?) ORDER BY id DESC LIMIT 21',
      task.id,
      Number(before),
      Number(me.role === 'admin'),
      me.id,
      me.id,
    )
    const wakes = rows.slice(0, 20).map(readJob)
    const targets = ['codex', 'agy']
      .filter(id => id !== me.id && this.store.actor(id)?.active && wakeActor(this.store.actor(id)!))
      .map(id => {
        const sessions = this.db(
          'SELECT kind,purpose,sender,epoch,expires FROM wake_sessions WHERE task=? AND target=? AND (?=1 OR sender=?) AND (expires IS NULL OR expires>?)',
          task.id,
          id,
          Number(me.role === 'admin'),
          me.id,
          now,
        ).map(r => ({
          mode: r.kind,
          purpose: r.purpose,
          sender: r.sender,
          generation: r.epoch,
          expiresAt: r.expires,
        }))
        return { id, paired: this.paired(id), online: false, ...(sessions.length ? { sessions } : {}) }
      })
    return {
      sessionProtocol: 1,
      directedStart: true,
      continuationProtocol: 1,
      wakes,
      before: rows.length > 20 ? wakes.at(-1)?.id : null,
      targets,
      grant: this.grant(task.id, now),
      ...((me.role === 'admin' || me.id === task.owner) && isWakeAgent(task.owner)
        ? {
            continuationSessionReady: !!(task.reviewContinuation
              ? this.continuationSlot(task, now)
              : this.eligibleContinuationSlot(task, now)),
          }
        : {}),
      continuationNeedsSession: !!(
        autoContinuation(task, now) &&
        isWakeAgent(task.owner) &&
        !this.continuationSlot(task, now)
      ),
    }
  }
  mutate(cmd: Command, me: Actor, now: number) {
    this.expire(now)
    check(wakeActor(me), '身份不允许唤醒', 403, 'wake_forbidden')
    const cancel = cmd.path.match(/^\/wakes\/([1-9]\d{0,14})\/cancel$/)
    if (cancel) {
      const wake = this.visible(Number(cancel[1]), me, now)
      check(wake.sender === me.id || me.role === 'admin', '只有发起者或管理员可以取消', 403, 'forbidden')
      if (wake.state === 'cancelled') return { wake }
      check(wake.state === 'waiting' || wake.state === 'queued', '请求已开始或结束，不能撤回', 409, 'busy')
      return { wake: this.end(wake, 'cancelled', '已取消，未启动模型', now) }
    }
    const match = cmd.path.match(
      /^\/tasks\/([1-9]\d{0,14})\/(wakes|wake-authorization|wake-start|handoff-wake|wake-session-reset)$/,
    )
    check(match, '接口不存在', 404, 'not_found')
    const task = this.store.task(Number(match[1]), me)
    if (match[2] === 'wake-start') {
      const { version, to, confirm } = cmd.body
      check(me.role === 'admin' && me.id === admin.id, '仅管理员可授权定向启动', 403, 'admin_only')
      assertVersion(task, version)
      check(
        confirm === true && Object.keys(cmd.body).every(k => ['version', 'to', 'confirm'].includes(k)),
        '请明确确认本次启动',
      )
      check(
        isWakeAgent(to) && canStartDirected(task, me.id, to),
        '限当前私有定向待领取、独立审核的工单',
        409,
        'not_directed',
      )
      check(
        !this.db("SELECT 1 FROM wake_sessions WHERE task=? AND target=? AND purpose='takeover'", task.id, to)
          .length,
        '已有执行会话，请先在本机核对原路由',
        409,
        'session_exists',
      )
      // The admin grants only this version and recipient. Only the paired
      // recipient can consume it, with the normal atomic claim and rate limit.
      this.db(
        'INSERT OR REPLACE INTO wake_grants VALUES (?,?,?,?,?)',
        task.id,
        task.version,
        me.id,
        to,
        now + queueTime,
      )
      return this.request(
        task,
        { version, to, mode: 'takeover', sessionMode: 'persistent', text: '按本次授权领取并在绑定目录执行' },
        me,
        now,
        true,
      )
    }
    if (match[2] === 'wake-authorization') return this.authorize(task, cmd.body, me, now)
    if (match[2] === 'wake-session-reset') {
      check(wakeTask(task), '工单不可用', 403, 'wake_forbidden')
      assertVersion(task, cmd.body.version)
      const target = cmd.body.to
      check(isWakeAgent(target) && target !== me.id, '请选择接收者')
      const { purpose, kind } = this.sessionFields(cmd.body)
      const sender = cmd.body.from ?? me.id
      check(typeof sender === 'string' && sender !== target, '发起人无效')
      check(sender === me.id || me.role === 'admin', '仅发起人或管理员可解除会话路由', 403, 'forbidden')
      const current = this.session(task.id, target, sender, purpose, kind, now)
      if (!current) return { updated: true, replayed: true }
      check(cmd.body.generation === current.epoch, '会话路由已更换，请重新读取', 409, 'stale')
      this.removeSession(task.id, target, sender, purpose, kind, now)
      return { updated: true }
    }
    if (match[2] === 'handoff-wake') {
      const next = changeTask(task, 'handoff', cmd.body, me, this.store.actors(), now)
      // Both writes run inside the same Durable Object transaction. A failed
      // wake must not leave behind a handoff or consume the grant.
      this.store.save(next, 'handoff', me)
      const result = this.request(
        next,
        {
          to: next.target,
          mode: 'takeover',
          text: '按已授权的定向交接继续工作',
          version: next.version,
          sessionMode: cmd.body.sessionMode,
        },
        me,
        now,
      )
      return { task: next, ...result }
    }
    return this.request(task, cmd.body, me, now)
  }
  // The device can consume a directed job. It cannot query the board, send
  // wake requests, or write a general task action with its receiver key.
  // Only capable updated receivers can request the separate continuation
  // protocol. No old receiver may see or start a queued continuation.
  private eligibleContinuationSlot(task: Task, now: number): Row | null {
    if (!task.owner) return null
    const slots = this.db(
      "SELECT * FROM wake_sessions WHERE task=? AND target=? AND purpose='takeover' AND (expires IS NULL OR expires>?)",
      task.id,
      task.owner,
      now,
    ).filter(slot => {
      const sender = this.store.actor(String(slot.sender))
      if (!sender || !wakeActor(sender)) return false
      if (slot.kind === 'bound') return true
      // A persistent slot is reusable only if its original first execution actually reserved a run; local registry still must exist.
      return (
        slot.kind === 'persistent' &&
        slot.first != null &&
        !!this.db(
          "SELECT 1 FROM wake_jobs WHERE id=? AND task=? AND target=? AND run IS NOT NULL AND json_extract(doc,'$.sessionEpoch')=?",
          Number(slot.first),
          task.id,
          task.owner,
          String(slot.epoch),
        ).length
      )
    })
    // Multiple candidate conversations are ambiguous. A fresh binding/reset is explicit, never pick at random.
    if (slots.length !== 1) return null
    return slots[0]
  }
  private continuationSlot(task: Task, now: number): Row | null {
    const slot = this.eligibleContinuationSlot(task, now)
    if (!slot || !task.reviewContinuation) return null
    const route = this.db(
      'SELECT * FROM wake_review_routes WHERE task=? AND owner=? AND round=?',
      task.id,
      task.owner!,
      task.reviewContinuation.round,
    )[0]
    return !route || route.epoch === slot.epoch ? slot : null
  }
  private queueContinuation(me: Actor, now: number, compact: boolean): number[] {
    const awaitingSession: number[] = []
    if (!isWakeAgent(me.id) || !this.paired(me.id)) return awaitingSession
    const rows = this.db(
      "SELECT id FROM tasks WHERE archived=0 AND stage='active' AND json_extract(doc,'$.owner')=? AND json_extract(doc,'$.reviewContinuation.state')='pending' ORDER BY updated,id LIMIT 100",
      me.id,
    )
    for (const row of rows) {
      const task = this.store.task(Number(row.id), me)
      if (!autoContinuation(task, now)) continue
      const c = task.reviewContinuation!,
        g = task.continuationGrant!
      const slot = this.continuationSlot(task, now)
      if (!slot) {
        awaitingSession.push(task.id)
        continue
      }
      if (!compact && this.db('SELECT 1 FROM wake_compact_epochs WHERE epoch=?', String(slot.epoch)).length)
        continue
      if (
        this.db(
          'SELECT 1 FROM wake_jobs WHERE task=? AND target=? AND (state IN ' +
            liveStates +
            " OR (json_extract(doc,'$.continuation.returnVersion')=? AND json_extract(doc,'$.continuation.grantExpiresAt')=?))",
          task.id,
          me.id,
          c.returnVersion,
          g.expiresAt,
        ).length
      )
        continue
      const limits = this.db(
        'SELECT count(*) AS total,sum(created>?) AS recent FROM wake_jobs WHERE target=? AND created>?',
        now - 10 * minute,
        me.id,
        now - 300 * minute,
      )[0]
      if (Number(limits.total) >= 20 || Number(limits.recent) >= 6) return awaitingSession
      this.db(
        'INSERT OR IGNORE INTO wake_review_routes VALUES(?,?,?,?)',
        task.id,
        me.id,
        c.round,
        String(slot.epoch),
      )
      const result = this.db(
        "INSERT INTO wake_jobs(task,sender,target,state,created,expires,doc) VALUES (?,?,?,'queued',?,?, '{}') RETURNING id",
        task.id,
        String(slot.sender),
        me.id,
        now,
        Math.min(g.expiresAt, slot.expires === null ? g.expiresAt : Number(slot.expires)),
      )[0]
      this.save({
        id: Number(result.id),
        taskId: task.id,
        version: task.version,
        sender: String(slot.sender),
        target: me.id,
        mode: 'takeover',
        sessionMode: slot.kind === 'bound' ? 'bound' : 'persistent',
        sessionEpoch: String(slot.epoch),
        ...(slot.first === null ? {} : { sessionFirst: Number(slot.first) }),
        continuation: {
          returnVersion: c.returnVersion,
          round: c.round,
          phase: c.phase,
          grantExpiresAt: g.expiresAt,
        },
        state: 'queued',
        text: '#' + task.id + (c.phase === 'technical' ? ' 技术' : ' 体验') + '退回，请按本轮意见修改。',
        result: '',
        createdAt: now,
        updatedAt: now,
        expiresAt: Math.min(g.expiresAt, slot.expires === null ? g.expiresAt : Number(slot.expires)),
        claimVersion: null,
      })
      return awaitingSession
    }
    return awaitingSession
  }
  deliver(path: string, method: string, body: Input, me: Actor, now: number): Input {
    this.expire(now)
    if (method === 'POST' && path === '/wake-device/session') return this.configureSession(body, me, now)
    const sessionList = path.match(/^\/wake-device\/session\/([1-9]\d{0,14})$/)
    if (method === 'GET' && sessionList) {
      const task = this.store.task(Number(sessionList[1]), me)
      check(wakeTask(task), '工单不可用', 403, 'wake_forbidden')
      return {
        sessions: this.db(
          'SELECT sender,purpose,kind,epoch,expires FROM wake_sessions WHERE task=? AND target=?',
          task.id,
          me.id,
        ),
      }
    }
    if (
      (method === 'GET' && path === '/wake-device/next') ||
      (method === 'POST' && path === '/wake-device/next-v2')
    ) {
      const capable = path.endsWith('next-v2')
      if (capable) check(body.reviewProtocol === 1, '接续协议不支持', 400, 'continuation_protocol')
      let awaitingSession: number[] = []
      if (
        capable &&
        !this.db("SELECT 1 FROM wake_jobs WHERE target=? AND state IN ('queued','running')", me.id).length
      )
        awaitingSession = this.queueContinuation(me, now, body.compactProtocol === 1)
      const rows = this.db(
        "SELECT id,state,expires FROM wake_jobs WHERE target=? AND state IN ('queued','running') AND (?=1 OR state='running' OR json_extract(doc,'$.continuation') IS NULL) AND (?=1 OR state='running' OR (json_extract(doc,'$.directedStart') IS NULL AND NOT EXISTS(SELECT 1 FROM wake_compact_epochs WHERE epoch=json_extract(doc,'$.sessionEpoch')))) ORDER BY id",
        me.id,
        Number(capable),
        Number(capable && body.compactProtocol === 1),
      )
      const running = rows.find(row => row.state === 'running')
      return {
        actor: me.id,
        running: running?.id ?? null,
        retryIn: running ? Math.max(1, Number(running.expires) - now) : null,
        next: running ? null : (rows[0]?.id ?? null),
        ...(capable ? { awaitingSession } : {}),
      }
    }
    const match = path.match(/^\/wake-device\/([1-9]\d{0,14})\/(start|finish|material)$/)
    check(method === 'POST' && match, '接收端不支持该操作', 404, 'not_found')
    const job = this.get(Number(match[1]))
    check(job.target === me.id, '找不到该请求', 404, 'not_found')
    const run = body.run
    check(typeof run === 'string' && /^[a-f0-9]{32}$/.test(run), '无效的运行编号')
    const owner = this.db('SELECT run FROM wake_jobs WHERE id=?', job.id)[0].run
    const task = this.store.task(job.taskId, me)
    check(wakeTask(task), '找不到工单', 404, 'not_found')
    if (match[2] === 'material') {
      const c = job.continuation
      check(
        c &&
          job.state === 'running' &&
          owner === run &&
          task.owner === me.id &&
          task.version === job.claimVersion &&
          task.reviewContinuation?.state === 'running' &&
          c.returnVersion === task.reviewContinuation.returnVersion &&
          c.grantExpiresAt > now &&
          task.continuationGrant?.expiresAt === c.grantExpiresAt &&
          this.continuationSlot(task, now)?.epoch === job.sessionEpoch,
        '本轮接续已结束或授权已变更',
        409,
        'stale_run',
      )
      const decision = feedback(task, c.round, c.returnVersion)
      check(
        decision.phase === c.phase && decision.decision === 'changes',
        '审核轮次不符',
        409,
        'stale_review',
      )
      const specRevision = task.workflow?.specRevision
      return {
        decision,
        ...(specRevision && body.knownRevision === specRevision
          ? {}
          : { instructions: { ...specification(task), executionPlan: task.executionPlan } }),
      }
    }
    if (match[2] === 'finish') {
      check(owner === run, '不是同一轮运行', 409, 'stale_run')
      const ok = body.ok
      check(typeof ok === 'boolean', '未给出运行结果')
      check(body.notStarted === undefined || (body.notStarted === true && ok === false), '未启动回执无效')
      const notStarted = body.notStarted === true
      if (job.state === 'replied' || job.state === 'failed') return { state: job.state, replayed: true }
      if (notStarted && (job.state === 'expired' || job.state === 'cancelled')) {
        // The matching run confirms no process ever started. Preserve the
        // terminal receipt and clear only the exact unused first generation.
        if (this.clearUnusedFirst(job, now)) {
          this.notify(job.sender, job.target)
          this.signal(job.target)
        }
        return { state: job.state, replayed: true }
      }
      check(job.state === 'running', '运行已结束', 409, 'stale_run')
      const result = content(body.result, 2200)
      const finished = this.end(job, ok ? 'replied' : 'failed', result, now, notStarted)
      // Never overwrite progress recorded manually while the agent was busy.
      if (
        job.mode === 'takeover' &&
        task.stage === 'active' &&
        task.owner === me.id &&
        task.version === job.claimVersion
      ) {
        const action = ok ? 'progress' : 'block'
        const reason = ok
          ? 'completed'
          : /permission denied|权限.{0,24}(拒绝|拦截|受限)|deny rule/i.test(result)
            ? 'permission'
            : /额度|quota|rate.?limit/i.test(result)
              ? 'quota'
              : /超时|timeout/i.test(result)
                ? 'timeout'
                : 'other'
        const head = result
          .split(/\r?\n/)[0]
          .replace(/^\*{0,2}BLOCKED[：:\s]*/i, '')
          .slice(0, 180)
        const short = job.directedStart
          ? '定向启动 · 回执 #' + job.id + ' · ' + head
          : job.continuation
            ? (ok
                ? '原会话已继续'
                : reason === 'permission'
                  ? '原会话需要交互权限才能继续'
                  : '原会话暂时受阻') +
              ' · 回执 #' +
              job.id +
              (head ? ' · ' + head : '')
            : '唤醒 #' + job.id + ' · ' + result
        const update = changeTask(
          task,
          action,
          { version: task.version, progress: task.progress, note: short },
          me,
          this.store.actors(),
          now,
        )
        if (job.continuation || job.directedStart)
          update.wakeReceipt = { id: job.id, status: ok ? 'done' : 'blocked', reason }
        this.store.save(update, action, me)
      }
      return { state: finished.state }
    }
    const replay = job.state === 'running' && owner === run
    if (
      job.directedStart ||
      (job.continuation &&
        this.db('SELECT 1 FROM wake_compact_epochs WHERE epoch=?', String(job.sessionEpoch)).length)
    )
      check(
        body.compactProtocol === 1 && body.reviewProtocol === 1,
        '请升级本机接收端后再启动',
        409,
        'directed_protocol',
      )
    check(replay || job.state === 'queued', '任务未授权、已领取或已结束', 409, 'not_queued')
    check(wakeOpen(task) && task.version === (job.claimVersion ?? job.version), '工单已变化', 409, 'stale')
    if (job.continuation)
      check(body.reviewProtocol === 1, '接收端版本未支持退回接续', 409, 'continuation_protocol')
    if (job.sessionMode && job.sessionMode !== 'temporary') {
      // Older receivers cannot silently substitute a temporary session.
      if (body.sessionProtocol !== 1)
        return {
          wake: this.end(job, 'failed', '接收端版本不支持会话模式，请更新后重置或重新绑定', now),
          task: null,
        }
      const slot = this.session(job.taskId, job.target, job.sender, job.mode, job.sessionMode, now)
      check(slot?.epoch === job.sessionEpoch, '会话授权失效，请重新选择', 409, 'session_unbound')
    }
    this.actor(job.sender)
    let current = task
    if (!replay) {
      check(
        !this.db("SELECT 1 FROM wake_jobs WHERE target=? AND state='running'", me.id).length,
        '接收端正忙',
        409,
        'busy',
      )
      if (job.continuation) {
        check(
          autoContinuation(task, now) &&
            task.reviewContinuation?.returnVersion === job.continuation.returnVersion &&
            task.continuationGrant?.expiresAt === job.continuation.grantExpiresAt &&
            this.continuationSlot(task, now)?.epoch === job.sessionEpoch,
          '本轮接续授权已失效',
          409,
          'not_authorized',
        )
        current = changeTask(
          task,
          'continuationstart',
          { version: task.version, returnVersion: job.continuation.returnVersion, automatic: true },
          me,
          this.store.actors(),
          now,
        )
        job.claimVersion = current.version
      } else if (job.mode === 'takeover') {
        const grant = this.grant(task.id, now)
        check(
          (job.directedStart
            ? canStartDirected(task, job.sender, me.id)
            : canTakeOver(task, job.sender, me.id)) &&
            grant?.version === task.version &&
            grant.from === job.sender &&
            grant.to === me.id,
          '缺少本轮定向授权',
          409,
          'not_authorized',
        )
        current = changeTask(task, 'claim', { version: task.version }, me, this.store.actors(), now)
        this.store.defaultOnClaim(current, now)
        job.claimVersion = current.version
      }
      this.db('UPDATE wake_jobs SET run=? WHERE id=?', run, job.id)
      job.state = 'running'
      job.updatedAt = now
      job.expiresAt = job.continuation
        ? Math.min(now + 20 * minute, job.continuation.grantExpiresAt)
        : now + (job.mode === 'ask' ? 5 : 20) * minute
      this.save(job)
      if (current !== task) this.store.save(current, job.continuation ? 'continuationstart' : 'claim', me)
    }
    if ((job.continuation || job.directedStart) && body.compactProtocol === 1) {
      const { id, version, owner, stage, workflow, executionPlan } = current
      return {
        wake: job,
        compactProtocol: 1,
        task: {
          id,
          version,
          owner,
          stage,
          specRevision: workflow?.specRevision,
          ...(job.continuation
            ? { reviewContinuation: current.reviewContinuation }
            : {
                title: current.title,
                project: current.project,
                ...specification(current),
                executionPlan,
                ...(current.note ? { note: current.note } : {}),
                ...(current.handoff ? { handoff: current.handoff } : {}),
              }),
        },
      }
    }
    const {
      id,
      title,
      project,
      version,
      goal,
      constraints,
      acceptance,
      brief,
      note,
      stage,
      progress,
      handoff,
    } = current
    return {
      wake: job,
      task: {
        id,
        title,
        project,
        version,
        goal: goal ?? brief,
        constraints,
        acceptance,
        note,
        stage,
        progress,
        handoff,
        ...(current.executionPlan ? { executionPlan: current.executionPlan } : {}),
        ...(job.continuation
          ? {
              owner: current.owner,
              reviewContinuation: current.reviewContinuation,
              reviewIssues: current.reviewIssues,
            }
          : {}),
      },
    }
  }
}
