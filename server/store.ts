import {
  admin,
  accountManager,
  accountOf,
  homeAccount,
  taskAccount,
  taskVisibility,
  taskManager,
  reviewable,
  taskAudience as taskAudienceForHistory,
  canSeeTask,
  available,
  changeTask,
  check,
  createTask,
  Fault,
  normalizeId,
  pickNext,
  requireAdmin,
  singleLine,
  taskEvent,
  type Action,
  type Activity,
  type Actor,
  type Input,
  type Task,
} from '../shared/model.ts'
import { DiscussionStore } from './discussion.ts'
import { WakeStore } from './wake.ts'
import { feedback, summary, taskView } from './compact.ts'
import {
  compareReference,
  formalReview,
  grantStatus,
  messagePreview,
  ownerCommentReference,
} from '../shared/review-context.ts'
import { legacyMigrationReady } from '../shared/model.ts'
import { NoticeStore } from './notices.ts'
import { nextAction } from '../shared/work-status.ts'
import { currentReviewer, type ContinuationPolicy } from '../shared/review-workflow.ts'

type Value = number | string | null
type Row = Record<string, Value>
export type Query = (sql: string, ...values: Value[]) => Row[]
export interface Grant {
  id: string
  generation: string
}
export interface Principal extends Grant {
  actor: Actor
  expires: number
}
export interface Command {
  path: string
  method: string
  params: URLSearchParams
  body: Input
  key: string
  fingerprint: string
  issuedHash: string
}
const decode = <T>(r: Row): T => JSON.parse(String(r.doc))
function decodeTask(row: Row): Task {
  const task = decode<Task>(row)
  return { ...task, accountId: taskAccount(task), visibility: taskVisibility(task) }
}
// Use the same access predicate for list, archive, queue and event queries, before pagination.
function taskAccess(alias: string, actor: Actor) {
  const d = alias + '.doc'
  if (actor.role === 'reviewer')
    return {
      sql: `(${alias}.archived=0 AND ${alias}.stage='review' AND COALESCE(json_extract(${d},'$.reviewPhase'),'technical')='technical' AND json_extract(${d},'$.review.to')=? AND json_extract(${d},'$.review.decision') IS NULL)`,
      bind: [actor.id],
    }
  return {
    sql: `(COALESCE(json_extract(${d},'$.accountId'),'relay-home')=?
      OR COALESCE(json_extract(${d},'$.visibility'),'private')='public'
      OR (${alias}.archived=0 AND (
        (${alias}.stage IN ('active','blocked','review') AND json_extract(${d},'$.owner')=?)
        OR (${alias}.stage IN ('ready','handoff') AND json_extract(${d},'$.target')=?)
        OR (${alias}.stage='review' AND COALESCE(json_extract(${d},'$.reviewPhase'),'technical')='technical' AND json_extract(${d},'$.review.to')=?)
      )))`,
    bind: [accountOf(actor), actor.id, actor.id, actor.id],
  }
}
const day = 86400000
const taskLimit = 300
const historyPage = 50
const taskPage = 100

function member(row: Row): Actor {
  return {
    id: String(row.id),
    name: String(row.name),
    role: row.role === 'user' ? 'user' : row.role === 'reviewer' ? 'reviewer' : 'agent',
    accountId: String(row.account ?? homeAccount),
    active: !!row.active,
    createdAt: Number(row.created),
  }
}
function numberParam(value: string | null, fallback: number) {
  if (value === null) return fallback
  check(/^\d{1,15}$/.test(value), '分页参数不正确')
  return Number(value)
}
export class Store {
  readonly notices: NoticeStore
  sql: Query
  discussion: DiscussionStore
  wake: WakeStore
  constructor(sql: Query) {
    this.sql = sql
    // Only the owning account's manager can restore this short-lived checkpoint. It is never in a read/list response.
    sql(
      'CREATE TABLE IF NOT EXISTS legacy_review_rollback(task INTEGER PRIMARY KEY,version INTEGER NOT NULL,doc TEXT NOT NULL)',
    )
    sql(`CREATE TABLE IF NOT EXISTS agents(
      id TEXT PRIMARY KEY, name TEXT NOT NULL, active INTEGER NOT NULL,
      created INTEGER NOT NULL, token TEXT UNIQUE, generation INTEGER NOT NULL,
      account TEXT NOT NULL DEFAULT 'relay-home', role TEXT NOT NULL DEFAULT 'agent')`)
    // In-place additive migration: every legacy member remains part of the original account.
    const agentColumns = sql('PRAGMA table_info(agents)').map(r => r.name)
    if (!agentColumns.includes('account'))
      sql("ALTER TABLE agents ADD COLUMN account TEXT NOT NULL DEFAULT 'relay-home'")
    if (!agentColumns.includes('role'))
      sql("ALTER TABLE agents ADD COLUMN role TEXT NOT NULL DEFAULT 'agent'")
    sql('CREATE INDEX IF NOT EXISTS agent_account ON agents(account,role)')
    sql(`CREATE TABLE IF NOT EXISTS grants(
      hash TEXT PRIMARY KEY, kind TEXT NOT NULL, id TEXT NOT NULL, generation TEXT NOT NULL,
      expires INTEGER NOT NULL)`)
    sql('CREATE INDEX IF NOT EXISTS grants_expiry ON grants(expires)')
    sql('CREATE TABLE IF NOT EXISTS failures(ip TEXT PRIMARY KEY, expires INTEGER, attempts INTEGER)')
    sql(`CREATE TABLE IF NOT EXISTS tasks(
      id INTEGER PRIMARY KEY, stage TEXT NOT NULL, archived INTEGER NOT NULL,
      updated INTEGER NOT NULL, doc TEXT NOT NULL)`)
    sql('CREATE INDEX IF NOT EXISTS task_lookup ON tasks(archived,stage,updated)')
    sql(`CREATE TABLE IF NOT EXISTS continuation_default_history(
      project TEXT NOT NULL, owner TEXT NOT NULL, revision INTEGER NOT NULL, enabled INTEGER NOT NULL,
      max_runs INTEGER NOT NULL, generation INTEGER NOT NULL, updated INTEGER NOT NULL,
      PRIMARY KEY(project,owner,revision))`)
    sql(`CREATE TABLE IF NOT EXISTS continuation_defaults(
      project TEXT NOT NULL, owner TEXT NOT NULL, revision INTEGER NOT NULL,
      enabled INTEGER NOT NULL, max_runs INTEGER NOT NULL, generation INTEGER NOT NULL,
      updated INTEGER NOT NULL, PRIMARY KEY(project,owner))`)
    sql(`CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, task INTEGER, doc TEXT NOT NULL)`)
    sql('CREATE INDEX IF NOT EXISTS task_timeline ON events(task,seq)')
    sql(`CREATE TABLE IF NOT EXISTS retries(
      actor TEXT NOT NULL, request TEXT NOT NULL, fingerprint TEXT NOT NULL, expires INTEGER NOT NULL,
      result TEXT NOT NULL, PRIMARY KEY(actor,request))`)
    sql('CREATE INDEX IF NOT EXISTS retry_expiry ON retries(expires)')
    sql('CREATE TABLE IF NOT EXISTS view_revisions(actor TEXT PRIMARY KEY, revision INTEGER NOT NULL)')
    const legacyRevision = this.revision()
    for (const actor of this.actors())
      sql(
        'INSERT OR IGNORE INTO view_revisions VALUES (?,?)',
        actor.id,
        accountOf(actor) === homeAccount ? legacyRevision : 0,
      )
    this.discussion = new DiscussionStore(sql, {
      task: (id, me) => this.task(id, me),
      actors: () => this.actors(),
      taskAccess,
      bump: actors => this.bump(actors),
    })
    this.wake = new WakeStore(sql, this)
    this.notices = new NoticeStore(sql)
  }
  private effectiveMember(row: Row): Actor {
    const actor = member(row)
    if (
      actor.active &&
      (actor.role === 'agent' || actor.role === 'reviewer') &&
      accountOf(actor) !== homeAccount
    )
      actor.active = !!this.sql(
        "SELECT 1 FROM agents WHERE id=? AND role='user' AND active=1",
        accountOf(actor),
      ).length
    return actor
  }
  actors() {
    return [
      admin,
      ...this.sql('SELECT id,name,active,created,account,role FROM agents ORDER BY created,id').map(r =>
        this.effectiveMember(r),
      ),
    ]
  }
  directory(me: Actor) {
    if (me.role === 'reviewer') {
      const ids = new Set([me.id])
      for (const t of this.open(me))
        for (const id of [
          t.author,
          t.owner,
          t.target,
          t.handoff?.from,
          t.handoff?.to,
          t.review?.by,
          currentReviewer(t),
        ])
          if (id) ids.add(id)
      return this.actors().filter(a => ids.has(a.id))
    }
    // Active handles are a collaboration directory; inactive foreign Agents are not exposed.
    return this.actors().filter(
      a => a.active || accountOf(a) === accountOf(me) || (me.role === 'admin' && a.role === 'user'),
    )
  }
  actor(id: string) {
    if (id === admin.id) return admin
    const row = this.sql('SELECT id,name,active,created,account,role FROM agents WHERE id=?', id)[0]
    return row ? this.effectiveMember(row) : null
  }
  revision(actor?: Actor | string) {
    if (actor === undefined) return Number(this.sql('SELECT IFNULL(MAX(seq),0) AS n FROM events')[0].n)
    const id = typeof actor === 'string' ? actor : actor.id
    return Number(this.sql('SELECT revision FROM view_revisions WHERE actor=?', id)[0]?.revision ?? 0)
  }
  bump(actors: Actor[]) {
    for (const actor of actors)
      this.sql(
        'INSERT INTO view_revisions VALUES (?,1) ON CONFLICT(actor) DO UPDATE SET revision=revision+1',
        actor.id,
      )
  }
  blocked(ip: string, now: number) {
    return !!this.sql('SELECT 1 FROM failures WHERE ip=? AND expires>? AND attempts>=12', ip, now).length
  }
  fail(ip: string, now: number) {
    this.sql('DELETE FROM failures WHERE expires<=?', now)
    this.sql(
      `INSERT INTO failures VALUES (?,?,1)
      ON CONFLICT(ip) DO UPDATE SET attempts=attempts+1`,
      ip,
      now + 60000,
    )
  }
  authenticate(
    kind: 'bearer' | 'session' | 'exchange',
    hash: string,
    ownerHash: string,
    now: number,
  ): Principal | null {
    if (!hash) return null
    if (kind === 'bearer' && hash === ownerHash) {
      return { actor: admin, id: admin.id, generation: ownerHash, expires: 0 }
    }
    if (kind !== 'session') {
      const row = this.sql('SELECT * FROM agents WHERE token=? AND active=1', hash)[0]
      if (row) {
        const actor = this.effectiveMember(row)
        if (!actor.active) return null
        return { actor, id: actor.id, generation: String(row.generation), expires: 0 }
      }
      if (kind === 'bearer') return null
    }
    const grant = this.sql(
      'SELECT * FROM grants WHERE hash=? AND kind=? AND expires>?',
      hash,
      kind === 'exchange' ? 'ticket' : 'session',
      now,
    )[0]
    if (!grant) return null
    if (kind === 'exchange') this.sql('DELETE FROM grants WHERE hash=?', hash)
    const actor =
      grant.id === admin.id
        ? grant.generation === ownerHash
          ? admin
          : null
        : this.sql(
            'SELECT * FROM agents WHERE id=? AND active=1 AND generation=?',
            grant.id,
            grant.generation,
          ).map(r => this.effectiveMember(r))[0]
    if (!actor?.active) return null
    return { actor, id: actor.id, generation: String(grant.generation), expires: Number(grant.expires) }
  }
  grant(principal: Grant, kind: 'ticket' | 'session', hash: string, now: number) {
    const expires = now + (kind === 'ticket' ? 120000 : 7 * day)
    this.sql('DELETE FROM grants WHERE expires<=?', now)
    this.sql('INSERT INTO grants VALUES (?,?,?,?,?)', hash, kind, principal.id, principal.generation, expires)
    return expires
  }
  logout(hash: string) {
    this.sql("DELETE FROM grants WHERE hash=? AND kind='session'", hash)
  }
  event(event: Activity) {
    return Number(
      this.sql(
        'INSERT INTO events(task,doc) VALUES (?,?) RETURNING seq',
        event.taskId,
        JSON.stringify(event),
      )[0].seq,
    )
  }
  history(task: number | null, before: number, me: Actor) {
    const visible = taskAccess('t', me)
    const scope = task === null ? '' : ' AND e.task=?'
    const bind: Value[] = [
      before,
      ...visible.bind,
      accountOf(me),
      me.id,
      accountOf(me),
      Number(me.role !== 'reviewer'),
    ]
    if (task !== null) bind.push(task)
    // Current visibility AND the visibility at event creation. Publishing a task does not
    // expose previous private notes/history; making it private revokes public access.
    const rows = this.sql(
      `SELECT e.seq,e.doc FROM events e LEFT JOIN tasks t ON e.task=t.id
      WHERE e.seq<? AND ((e.task IS NOT NULL AND ${visible.sql} AND (
        COALESCE(json_extract(e.doc,'$.visibility'),'private')='public'
        OR COALESCE(json_extract(e.doc,'$.accountId'),'relay-home')=?
        OR EXISTS(SELECT 1 FROM json_each(json_extract(e.doc,'$.audience')) WHERE value=?)
      )) OR (e.task IS NULL AND COALESCE(json_extract(e.doc,'$.accountId'),'relay-home')=? AND ?=1))${scope}
      ORDER BY e.seq DESC LIMIT ?`,
      ...bind,
      historyPage + 1,
    )
    const events = rows.slice(0, historyPage).map(r => ({ ...decode<Activity>(r), seq: Number(r.seq) }))
    return { events, before: rows.length > historyPage ? events[events.length - 1].seq : null }
  }
  task(id: number, me?: Actor) {
    const row = this.sql('SELECT doc FROM tasks WHERE id=?', id)[0]
    check(row, '任务不存在', 404, 'not_found')
    const task = decodeTask(row)
    check(!me || canSeeTask(task, me), '任务不存在', 404, 'not_found')
    return task
  }
  open(me?: Actor) {
    const visible = me ? taskAccess('t', me) : null
    return this.sql(
      "SELECT t.doc FROM tasks t WHERE t.archived=0 AND t.stage!='done'" +
        (visible ? ' AND ' + visible.sql : '') +
        ' ORDER BY t.updated DESC,t.id DESC',
      ...(visible?.bind ?? []),
    ).map(decodeTask)
  }
  save(task: Task, action: Action, me: Actor) {
    const old = this.sql('SELECT doc FROM tasks WHERE id=?', task.id)[0]
    const before = old ? decodeTask(old) : null
    this.sql(
      `INSERT INTO tasks(id,stage,archived,updated,doc) VALUES(?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET stage=excluded.stage,archived=excluded.archived,
       updated=excluded.updated,doc=excluded.doc`,
      task.id,
      task.stage,
      Number(task.archived),
      task.updatedAt,
      JSON.stringify(task),
    )
    const event = taskEvent(task, action, me)
    if (action === 'migrate' && before?.review) {
      // Archive exact prior evidence under its pre-migration historical audience only.
      event.legacyReview = structuredClone(before.review)
      event.migration = task.legacyMigration
      const row = this.sql(
        "SELECT doc FROM events WHERE task=? AND json_extract(doc,'$.kind') IN ('submit','complete') AND json_extract(doc,'$.reviewRound')=? ORDER BY seq DESC LIMIT 1",
        task.id,
        before.review.round,
      )[0]
      const original = row ? decode<Activity>(row) : undefined
      // A new public task or newly named reviewer cannot unseal a formerly private submission.
      event.visibility =
        taskVisibility(before) === 'public' && original?.visibility === 'public' ? 'public' : 'private'
      event.audience = taskAudienceForHistory(before).filter(
        a => original?.visibility === 'public' || original?.audience?.includes(a),
      )
    }
    const seq = this.event(event)
    if (before && action === 'migrate')
      this.sql(
        'INSERT OR REPLACE INTO legacy_review_rollback(task,version,doc) VALUES(?,?,?)',
        task.id,
        task.version,
        JSON.stringify(before),
      )
    else if (before?.legacyMigration) this.sql('DELETE FROM legacy_review_rollback WHERE task=?', task.id)
    // The prior route is inert until an actual reviewed submission; fresh submit replaces it.
    // A migration/reversal alone never drains authority, rotates sessions or enqueues work.
    if (before && action !== 'migrate' && action !== 'unmigrate') this.wake.changed(task, before, action)
    if (action === 'submit' || action === 'complete') this.discussion.recordSubmission(task)
    this.notices.changed(task, action)
    if (task.stage === 'review' && ['submit', 'complete', 'approve', 'retargetreview'].includes(action)) {
      const to = currentReviewer(task)
      const phase = task.reviewPhase === 'experience' ? 'experience' : 'technical'
      if (to && to !== me.id)
        this.discussion.reviewNotice(
          task,
          to,
          phase === 'experience' ? 'experience_review' : 'technical_review',
          phase,
          me,
        )
    } else if (task.stage === 'active' && ['revise', 'experiencerevise'].includes(action) && task.owner) {
      this.discussion.reviewNotice(
        task,
        task.owner,
        'review_return',
        action === 'revise' ? 'technical' : 'experience',
        me,
      )
    }
    this.bump(
      this.actors().filter(
        actor => actor.active && (canSeeTask(task, actor) || (before && canSeeTask(before, actor))),
      ),
    )
    return { task, seq }
  }
  hasCapacity(accountId: string) {
    const n = Number(
      this.sql(
        "SELECT count(*) AS n FROM tasks WHERE archived=0 AND stage!='done' AND COALESCE(json_extract(doc,'$.accountId'),'relay-home')=?",
        accountId,
      )[0].n,
    )
    check(n < taskLimit, '此账户已有 300 个未完成任务，请先完成或归档一部分', 409, 'capacity')
  }
  manage(cmd: Command, me: Actor, now: number) {
    const { path, body, issuedHash } = cmd
    const accountRoute = path.startsWith('/accounts')
    if (accountRoute) requireAdmin(me)
    else check(accountManager(me), '只有账户管理员可以管理成员', 403, 'admin_only')
    let kind: Activity['kind']
    let id: string
    if (path === '/agents' || path === '/accounts') {
      id = normalizeId(body.id)
      const name = singleLine(body.name, '显示名', 40, true)
      const actors = this.actors()
      check(actors.length < 101, '已达到 100 个成员的上限', 409, 'capacity')
      check(
        !actors.some(a => a.id === id || a.name.toLowerCase() === name.toLowerCase()),
        '标识或显示名已被使用',
        409,
        'duplicate',
      )
      const role = accountRoute ? 'user' : (body.role ?? 'agent')
      check(accountRoute || role === 'agent' || role === 'reviewer', '成员类型应为 agent 或 reviewer')
      this.sql(
        'INSERT INTO agents(id,name,active,created,token,generation,account,role) VALUES (?,?,1,?,?,1,?,?)',
        id,
        name,
        now,
        issuedHash,
        accountRoute ? id : accountOf(me),
        role as string,
      )
      this.sql('INSERT INTO view_revisions VALUES (?,0)', id)
      kind = 'joined'
    } else {
      const match = path.match(/^\/(agents|accounts)\/([a-z0-9_-]+)\/(rotate|disable)$/)
      check(match, '接口不存在', 404, 'not_found')
      id = normalizeId(match[2])
      const row = this.sql('SELECT * FROM agents WHERE id=?', id)[0]
      check(
        row &&
          (accountRoute
            ? row.role === 'user'
            : (row.role === 'agent' || row.role === 'reviewer') && row.account === accountOf(me)),
        '成员不存在',
        404,
        'not_found',
      )
      check(
        body.generation === undefined || body.generation === row.generation,
        '密钥状态有变化，请刷新',
        409,
        'stale',
      )
      const disable = match[3] === 'disable'
      if (disable) {
        const ids = accountRoute
          ? new Set(
              this.actors()
                .filter(a => accountOf(a) === id)
                .map(a => a.id),
            )
          : new Set([id])
        const pending = this.open().filter(
          t =>
            (t.owner && ids.has(t.owner)) ||
            (t.target && ids.has(t.target)) ||
            (t.stage === 'review' && ids.has(currentReviewer(t) ?? '')) ||
            (!!t.workflow?.experience?.to && ids.has(t.workflow.experience.to)) ||
            (!!t.reviewPlan?.to && ids.has(t.reviewPlan.to)),
        )
        check(!pending.length, '请先交接或退回该成员或账户的执行中任务', 409, 'busy')
      }
      this.sql(
        'UPDATE agents SET active=?,token=?,generation=generation+1 WHERE id=?',
        Number(!disable),
        disable ? null : issuedHash,
        id,
      )
      if (accountRoute && disable) {
        this.sql('DELETE FROM grants WHERE id IN (SELECT id FROM agents WHERE account=?)', id)
        // A disabled account cannot regain its previous child credentials through a later account rotation.
        this.sql(
          "UPDATE agents SET active=0,token=NULL,generation=generation+1 WHERE account=? AND role IN ('agent','reviewer')",
          id,
        )
      } else this.sql('DELETE FROM grants WHERE id=?', id)
      kind = disable ? 'disabled' : 'rotated'
      this.wake.revoke(id, now)
      // Dot has no native wake device; rotation must also retire its old task authority.
      if (id === 'dot') {
        for (const r of this.sql(
          "SELECT id FROM tasks WHERE archived=0 AND json_extract(doc,'$.continuationGrant.owner')=?",
          id,
        )) {
          const t = this.task(Number(r.id), admin)
          this.save(
            changeTask(
              t,
              'continuationauthorize',
              { version: t.version, enabled: false },
              admin,
              this.actors(),
              now,
            ),
            'continuationauthorize',
            admin,
          )
        }
      }
    }
    const agent = this.effectiveMember(this.sql('SELECT * FROM agents WHERE id=?', id)[0])
    this.event({
      seq: 0,
      taskId: null,
      accountId: accountOf(agent),
      visibility: 'private',
      by: me.id,
      title: agent.name,
      kind,
      message: '',
      progress: null,
      handoff: null,
      target: id,
      at: now,
    })
    // The active member directory is visible for cross-account public cooperation.
    this.bump(this.actors().filter(a => a.active && (a.role !== 'reviewer' || a.id === agent.id)))
    return { agent }
  }
  private policy(row: Row): ContinuationPolicy {
    const generation = this.sql(
      'SELECT generation,active,account FROM agents WHERE id=?',
      String(row.owner),
    )[0]
    return {
      project: String(row.project),
      owner: String(row.owner),
      revision: Number(row.revision),
      enabled:
        !!row.enabled &&
        !!generation?.active &&
        generation.account === homeAccount &&
        generation.generation === row.generation,
      maxRuns: Number(row.max_runs),
      updatedAt: Number(row.updated),
    }
  }
  private policies() {
    return this.sql('SELECT * FROM continuation_defaults ORDER BY project,owner').map(r => this.policy(r))
  }
  private changePolicy(body: Input, me: Actor, now: number) {
    requireAdmin(me)
    const project = singleLine(body.project, '指定项目', 40, true)
    check(project !== '通用', '请选择明确的单个项目名称')
    const owner = body.owner
    check(typeof owner === 'string' && ['codex', 'agy', 'dot'].includes(owner), '请选择明确执行人')
    const member = this.actor(owner)
    check(member?.active && member.role === 'agent' && accountOf(member) === homeAccount, '执行人不可用')
    check(typeof body.enabled === 'boolean', '请明确启用或关闭项目默认')
    const max = body.maxRuns ?? 3
    check(Number.isInteger(max) && Number(max) >= 1 && Number(max) <= 3, '每轮任务授权最多 1–3 次')
    const old = this.sql('SELECT * FROM continuation_defaults WHERE project=? AND owner=?', project, owner)[0]
    check(body.revision === Number(old?.revision ?? 0), '项目默认已变化，请刷新后重试', 409, 'stale')
    check(
      !!old || Number(this.sql('SELECT COUNT(*) AS n FROM continuation_defaults')[0].n) < 100,
      '项目默认数量已达上限',
    )
    const generation = Number(this.sql('SELECT generation FROM agents WHERE id=?', owner)[0].generation)
    this.sql(
      'INSERT INTO continuation_defaults VALUES (?,?,?,?,?,?,?) ON CONFLICT(project,owner) DO UPDATE SET revision=excluded.revision,enabled=excluded.enabled,max_runs=excluded.max_runs,generation=excluded.generation,updated=excluded.updated',
      project,
      owner,
      Number(old?.revision ?? 0) + 1,
      Number(body.enabled),
      Number(max),
      generation,
      now,
    )
    this.sql(
      'INSERT INTO continuation_default_history VALUES (?,?,?,?,?,?,?)',
      project,
      owner,
      Number(old?.revision ?? 0) + 1,
      Number(body.enabled),
      Number(max),
      generation,
      now,
    )
    this.bump([me])
    return { policies: this.policies() }
  }
  private defaultOnCreate(task: Task, body: Input) {
    check(
      body.continuationMode === undefined ||
        body.continuationMode === 'default' ||
        body.continuationMode === 'off',
      '请选择默认自动继续或仅本单关闭',
    )
    if (
      body.continuationMode === 'off' ||
      taskAccount(task) !== homeAccount ||
      taskVisibility(task) !== 'private' ||
      !task.target ||
      !task.workflow ||
      task.reviewPlan?.mode !== 'independent' ||
      !task.reviewPlan.to ||
      task.executionPlan?.mode === 'interactive'
    )
      return task
    const row = this.sql(
      'SELECT * FROM continuation_defaults WHERE project=? AND owner=?',
      task.project,
      task.target,
    )[0]
    if (!row) return task
    const p = this.policy(row)
    if (p.enabled)
      task.continuationDefault = {
        project: p.project,
        owner: p.owner,
        revision: p.revision,
        maxRuns: p.maxRuns,
      }
    return task
  }
  defaultOnClaim(task: Task, now: number) {
    const d = task.continuationDefault
    if (!d) return task
    delete task.continuationDefault
    if (
      taskAccount(task) !== homeAccount ||
      taskVisibility(task) !== 'private' ||
      task.owner !== d.owner ||
      task.project !== d.project ||
      !task.workflow ||
      task.reviewPlan?.mode !== 'independent' ||
      task.executionPlan?.mode === 'interactive'
    )
      return task
    const row = this.sql(
      'SELECT * FROM continuation_defaults WHERE project=? AND owner=?',
      d.project,
      d.owner,
    )[0]
    if (!row) return task
    const p = this.policy(row)
    if (p.enabled && p.revision === d.revision && p.maxRuns === d.maxRuns)
      task.continuationGrant = { owner: d.owner, by: 'admin', expiresAt: now + day, remaining: d.maxRuns }
    return task
  }
  private legacyCandidateConflict(t: Task) {
    if (t.archived || t.workflow || t.stage !== 'review' || !t.review || t.review.decision) return false
    const reference = this.discussion.ownerCandidateForDecision(t)
    return !!reference && compareReference(formalReview(t), reference) !== 'same'
  }
  // A same-account reader may see the factual candidate conflict. External
  // readers receive the same neutral legacy guidance independently of whether
  // a historical private comment exists; do not expose an internal boolean.
  private actionHint(t: Task, me: Actor): string | undefined {
    if (t.archived) return undefined
    if (t.stage === 'review' && t.review && !t.workflow && !t.review.decision) {
      if (accountOf(me) !== taskAccount(t))
        return '请核对当前可见的正式交付；确认一致则由审核员复核。无法确认时请所属管理员核对，需重提则由执行者正式送审。'
      if (this.legacyCandidateConflict(t))
        return '旧单正式交付尚无法确认一致，当前不能作出审核决定。请所属管理员核对并办理迁移，原执行者正式重新送审。'
    }
    if (!this.canReadFormal(t, me)) return nextAction(t, false)
    return undefined
  }
  private actionHints(tasks: Task[], me: Actor) {
    const overrides: Record<number, string> = {}
    for (const t of tasks) {
      const hint = this.actionHint(t, me)
      if (hint) overrides[t.id] = hint
    }
    return overrides
  }
  private canReadFormal(t: Task, me: Actor) {
    if (!t.review || accountOf(me) === taskAccount(t)) return true
    const source = this.sql(
      "SELECT doc FROM events WHERE task=? AND json_extract(doc,'$.kind') IN ('submit','complete') AND json_extract(doc,'$.reviewRound')=? ORDER BY seq DESC LIMIT 1",
      t.id,
      t.review.round,
    )[0]
    if (!source) return false
    const e = decode<Activity>(source)
    if (e.visibility !== 'public' && !(e.audience ?? []).includes(me.id)) return false
    // A public submission may have been retargeted or decided while private. Do not
    // project that later identity or decision to readers outside the original audience.
    return !this.sql(
      "SELECT 1 FROM events WHERE task=? AND json_extract(doc,'$.reviewRound')=? AND json_extract(doc,'$.kind') IN ('retargetreview','approve','revise','experienceapprove','experiencerevise') AND COALESCE(json_extract(doc,'$.visibility'),'private')!='public' AND NOT EXISTS(SELECT 1 FROM json_each(json_extract(doc,'$.audience')) WHERE value=?) LIMIT 1",
      t.id,
      t.review.round,
      me.id,
    ).length
  }
  private patrol(params: URLSearchParams, me: Actor, now: number) {
    const after = numberParam(params.get('after'), 0)
    const visible = taskAccess('t', me)
    // Page by the last visible event for each task. A second edit while paging
    // moves the task forward, never behind the cursor. No event bodies leave here.
    const rows = this.sql(
      `SELECT max(e.seq) AS cursor,t.doc FROM events e JOIN tasks t ON t.id=e.task
      WHERE e.seq>? AND ${visible.sql} AND (
        COALESCE(json_extract(e.doc,'$.visibility'),'private')='public' OR
        COALESCE(json_extract(e.doc,'$.accountId'),'relay-home')=? OR
        EXISTS(SELECT 1 FROM json_each(json_extract(e.doc,'$.audience')) WHERE value=?))
      GROUP BY t.id ORDER BY cursor LIMIT ?`,
      after,
      ...visible.bind,
      accountOf(me),
      me.id,
      taskPage + 1,
    )
    const page = rows.slice(0, taskPage)
    const inbox = this.discussion.inbox(new URLSearchParams({ unread: 'true' }), me)
    const notices = this.notices.fallback(me, now)
    const ids = [...new Set(inbox.items.map(i => i.taskId))]
    const owners = new Map(
      ids.length
        ? this.sql(
            "SELECT t.id,json_extract(t.doc,'$.owner') AS owner,json_extract(t.doc,'$.review.at') AS at,b.message AS floor FROM tasks t LEFT JOIN discussion_submission_boundary b ON b.task=t.id AND b.round=json_extract(t.doc,'$.review.round') AND b.submitted=json_extract(t.doc,'$.review.at') WHERE t.archived=0 AND t.stage IN ('active','blocked','review') AND t.id IN (" +
              ids.map(() => '?').join(',') +
              ')',
            ...ids,
          ).map(r => [Number(r.id), r])
        : [],
    )
    return {
      ...(notices.length ? { notices } : {}),
      cursor: Number(page.at(-1)?.cursor ?? after),
      more: rows.length > taskPage,
      changes: page.map(r => {
        const t = decodeTask(r)
        return summary(t, now, this.canReadFormal(t, me))
      }),
      unread: inbox.unread,
      before: inbox.before,
      items: inbox.items.map(({ taskId, reason, message }) => {
        const row = owners.get(taskId)
        const hint =
          !message.system &&
          row?.owner === message.author &&
          message.id > Number(row.floor ?? 0) &&
          message.createdAt >= Number(row.at ?? 0)
            ? (message.candidate ?? ownerCommentReference(message.text))
            : null
        return {
          taskId,
          reason,
          id: message.id,
          by: message.author,
          ...(hint
            ? {
                reportedCandidate: {
                  ...hint,
                  ...this.discussion.freshness(taskId, message.id, me),
                  source: message.candidate ? 'owner_comment_fields' : 'owner_comment_text',
                  formal: false,
                },
              }
            : {}),
        }
      }),
    }
  }
  read(cmd: Command, me: Actor, now = Date.now()) {
    const { path, params } = cmd
    const before = numberParam(params.get('before'), Number.MAX_SAFE_INTEGER)
    if (path === '/me')
      return {
        me,
        capabilities: {
          reviewPlan: true,
          reviewerRole: true,
          reviewWorkflow: true,
          reviewEvidenceBindings: true,
          reviewObligations: true,
          continuationProtocol: 1,
          continuationDefaults: true,
          compactContinuation: true,
          compactTasks: true,
          reviewContext: 1,
        },
      }
    if (path === '/board') {
      const revision = this.revision(me)
      if (params.get('since') === String(revision)) return { revision, unchanged: true }
      const visible = taskAccess('t', me)
      const done = this.sql(
        "SELECT t.doc FROM tasks t WHERE t.stage='done' AND t.archived=0 AND " +
          visible.sql +
          ' ORDER BY t.updated DESC,t.id DESC LIMIT 100',
        ...visible.bind,
      )
      const tasks = [...this.open(me), ...done.map(decodeTask)]
      return {
        me,
        actors: this.directory(me),
        tasks,
        nextActions: this.actionHints(tasks, me),
        revision,
        inboxUnread: this.discussion.unread(me),
        ...(me.role === 'admin' ? { continuationPolicies: this.policies() } : {}),
        ...this.history(null, Number.MAX_SAFE_INTEGER, me),
      }
    }
    if (path === '/continuation-defaults') {
      requireAdmin(me)
      return { policies: this.policies() }
    }
    if (path === '/agents') return { actors: this.directory(me) }
    if (path === '/accounts') {
      requireAdmin(me)
      return { accounts: this.actors().filter(a => a.role === 'user' || a.role === 'admin') }
    }
    if (path === '/events') return this.history(null, before, me)
    if (path === '/patrol') return this.patrol(params, me, now)
    const result = path.match(/^\/tasks\/([1-9]\d{0,14})\/feedback$/)
    if (result) {
      const task = this.task(Number(result[1]), me)
      return feedback(
        task,
        params.has('round') ? numberParam(params.get('round'), 0) : undefined,
        params.has('returnVersion') ? numberParam(params.get('returnVersion'), 0) : undefined,
      )
    }
    if (path === '/inbox') {
      if (params.get('view') === 'groups') return this.discussion.inboxGroups(params, me)
      const page = this.discussion.inbox(params, me)
      if (params.get('view') === 'preview')
        return {
          ...page,
          items: page.items.map(({ message, ...entry }) => ({
            ...entry,
            message: {
              id: message.id,
              taskId: entry.taskId,
              author: message.author,
              createdAt: message.createdAt,
              ...(message.system ? { system: message.system } : {}),
              preview: messagePreview(message.text),
            },
          })),
        }
      return params.get('view') === 'summary'
        ? {
            ...page,
            items: page.items.map(i => ({
              message: { id: i.message.id },
              taskId: i.taskId,
              reason: i.reason,
            })),
          }
        : { ...page }
    }
    if (path.includes('/wakes')) {
      const result = this.wake.read(cmd, me, now)
      if (result) return result
    }
    const single = path.match(/^\/messages\/([1-9]\d{0,14})$/)
    if (single) return { message: this.discussion.lookup(Number(single[1]), me) }
    const migration = path.match(/^\/tasks\/([1-9]\d{0,14})\/migration$/)
    if (migration) {
      const task = this.task(Number(migration[1]), me)
      legacyMigrationReady(task, me)
      const reportedCandidate = this.discussion.reported(task, me)
      return {
        preview: true,
        taskId: task.id,
        version: task.version,
        expectedRound: task.review!.round,
        expectedMessageId: reportedCandidate?.messageId ?? 0,
        formalReview: formalReview(task),
        reportedCandidate,
        continuation: grantStatus(task, now),
        next: '原执行者以新版证据正式重新送审；不会自动唤醒或继承旧通过。',
      }
    }
    const thread = path.match(/^\/tasks\/([1-9]\d{0,14})\/messages$/)
    if (thread) {
      const page = this.discussion.thread(Number(thread[1]), params, me)
      return params.get('view') === 'summary'
        ? {
            ...page,
            messages: page.messages.map(m => ({
              id: m.id,
              taskId: m.taskId,
              author: m.author,
              createdAt: m.createdAt,
              visibility: m.visibility,
              replyTo: m.replyTo,
              preview: messagePreview(m.text),
              ...(m.candidate ? { candidate: m.candidate } : {}),
            })),
          }
        : { ...page }
    }
    if (path === '/tasks') {
      const after = numberParam(params.get('after'), 0)
      const archived = Number(params.get('archived') === 'true')
      const filter = params.get('scope') ?? 'all'
      check(
        [
          'all',
          'available',
          'mine',
          'ready',
          'active',
          'handoff',
          'blocked',
          'review',
          'reviewable',
          'experience',
          'continuations',
          'done',
        ].includes(filter),
        '未知的筛选条件',
      )
      const visible = taskAccess('t', me)
      const query: string[] = ['t.archived=?', 't.id>?', visible.sql]
      const bind: Value[] = [archived, after, ...visible.bind]
      if (filter === 'available') {
        query.push(
          "stage IN ('ready','handoff') AND (json_extract(doc,'$.target') IS NULL OR json_extract(doc,'$.target')=?) AND (json_extract(doc,'$.reviewPlan.to') IS NULL OR json_extract(doc,'$.reviewPlan.to')!=? OR json_extract(doc,'$.reviewPlan.mode')='self') AND COALESCE(json_extract(doc,'$.workflow.experience.to'),'')!=?",
        )
        bind.push(me.id, me.id, me.id)
      } else if (filter === 'reviewable') {
        query.push(
          "stage='review' AND ((COALESCE(json_extract(doc,'$.reviewPhase'),'technical')='technical' AND COALESCE(json_extract(doc,'$.workflow.experience.to'),'')!=? AND ((json_extract(doc,'$.owner')!=? AND json_extract(doc,'$.review.by')!=?) OR (?='dot' AND COALESCE(json_extract(doc,'$.accountId'),'relay-home')='relay-home' AND json_extract(doc,'$.author')='dot' AND json_extract(doc,'$.owner')='dot' AND json_extract(doc,'$.review.by')='dot' AND json_extract(doc,'$.review.to')='dot' AND json_extract(doc,'$.reviewPlan.mode')='self' AND json_extract(doc,'$.reviewPlan.level')='routine' AND json_extract(doc,'$.review.mode')='self')) AND json_extract(doc,'$.review.decision') IS NULL AND (json_extract(doc,'$.review.to') IS NULL OR json_extract(doc,'$.review.to')=?)) OR (?=1 AND json_extract(doc,'$.reviewPhase')='experience' AND json_extract(doc,'$.experienceReview.to')=? AND json_extract(doc,'$.experienceReview.decision') IS NULL AND json_extract(doc,'$.review.decision')='approved'))",
        )
        bind.push(me.id, me.id, me.id, me.id, me.id, Number(accountManager(me)), me.id)
      } else if (filter === 'mine') {
        query.push(
          "(json_extract(doc,'$.owner')=? OR json_extract(doc,'$.target')=? OR (stage='review' AND CASE WHEN json_extract(doc,'$.reviewPhase')='experience' THEN json_extract(doc,'$.experienceReview.to') ELSE json_extract(doc,'$.review.to') END =?))",
        )
        bind.push(me.id, me.id, me.id)
      } else if (filter === 'experience') {
        query.push("stage='review' AND json_extract(doc,'$.reviewPhase')='experience'")
      } else if (filter === 'continuations') {
        query.push(
          "stage IN ('active','blocked') AND json_extract(doc,'$.reviewContinuation.state') IN ('pending','running','blocked') AND (json_extract(doc,'$.reviewContinuation.owner')=? OR (?=1 AND COALESCE(json_extract(doc,'$.accountId'),'relay-home')=?))",
        )
        bind.push(me.id, Number(accountManager(me)), accountOf(me))
      } else if (filter !== 'all') {
        query.push('stage=?')
        bind.push(filter)
      }
      if (params.get('project')) {
        query.push("json_extract(doc,'$.project')=?")
        bind.push(params.get('project'))
      }
      const visibility = params.get('visibility')
      if (visibility !== null) {
        check(['private', 'public'].includes(visibility), '未知可见性筛选')
        query.push("COALESCE(json_extract(t.doc,'$.visibility'),'private')=?")
        bind.push(visibility)
      }
      const rows = this.sql(
        'SELECT t.doc FROM tasks t WHERE ' + query.join(' AND ') + ' ORDER BY t.id LIMIT ?',
        ...bind,
        taskPage + 1,
      )
      const tasks = rows.slice(0, taskPage).map(decodeTask)
      return {
        tasks:
          params.get('view') === 'summary'
            ? tasks.map(t => summary(t, now, this.canReadFormal(t, me)))
            : tasks,
        after: rows.length > taskPage ? tasks[tasks.length - 1].id : null,
      }
    }
    const match = path.match(/^\/tasks\/([1-9]\d{0,14})$/)
    check(match, '接口不存在', 404, 'not_found')
    const task = this.task(Number(match[1]), me)
    const view = params.get('view')
    if (view === 'history') return this.history(task.id, before, me)
    if (view)
      return (
        taskView(
          task,
          view,
          now,
          view === 'summary' ? this.discussion.reported(task, me) : null,
          this.canReadFormal(task, me),
          view === 'summary' ? this.actionHint(task, me) : undefined,
        ) ?? {}
      )
    const nextAction = this.actionHint(task, me)
    return { task, ...(nextAction ? { nextAction } : {}), ...this.history(task.id, before, me) }
  }
  mutate(cmd: Command, me: Actor, now: number) {
    const { path, body } = cmd
    if (path === '/continuation-defaults') return this.changePolicy(body, me, now)
    if (path.startsWith('/agents') || path.startsWith('/accounts')) return this.manage(cmd, me, now)
    if (path === '/inbox/read') return this.discussion.readAll(body, me, now)
    if (
      path.includes('/wakes') ||
      path.endsWith('/wake-authorization') ||
      path.endsWith('/wake-start') ||
      path.endsWith('/handoff-wake') ||
      path.endsWith('/wake-session-reset')
    )
      return this.wake.mutate(cmd, me, now)
    const read = path.match(/^\/inbox\/([1-9]\d{0,14})\/read$/)
    if (read) return this.discussion.readOne(Number(read[1]), body, me, now)
    const discussion = path.match(/^\/tasks\/([1-9]\d{0,14})\/(messages|follow)$/)
    if (discussion) {
      const id = Number(discussion[1])
      if (discussion[2] === 'messages') return this.discussion.post(id, body, me, now)
      const result = this.discussion.follow(id, body, me, now)
      if (me.id === admin.id && !result.following) this.notices.unfollow(id)
      return result
    }
    if (path === '/tasks') {
      check(me.role !== 'reviewer', '专用审核身份不能创建执行任务', 403, 'review_only')
      this.hasCapacity(accountOf(me))
      const id = Number(this.sql('SELECT IFNULL(MAX(id),0)+1 AS id FROM tasks')[0].id)
      return this.save(this.defaultOnCreate(createTask(id, body, me, this.actors(), now), body), 'create', me)
    }
    if (path === '/claim-next') {
      check(me.role !== 'reviewer', '专用审核身份不能领取执行任务', 403, 'review_only')
      const project = singleLine(body.project, '项目', 40)
      const next = pickNext(this.open(me), me.id, project, body.another === true)
      if (!next || !available(next, me.id)) return { task: next, resumed: !!next }
      const task = changeTask(next, 'claim', { version: next.version }, me, this.actors(), now)
      return { ...this.save(this.defaultOnClaim(task, now), 'claim', me), resumed: false }
    }
    const match = path.match(/^\/tasks\/([1-9]\d{0,14})\/([a-z]+)$/)
    check(match, '接口不存在', 404, 'not_found')
    const prior = this.task(Number(match[1]), me)
    const action = match[2] as Action
    if (['approve', 'revise'].includes(action) && !prior.workflow && reviewable(prior, me.id)) {
      check(
        body.verification === undefined && body.evidence === undefined,
        '旧工单未绑定结构化证据，请由管理员预览迁移后让执行者正式提交新版',
        409,
        'unbound_legacy',
      )
      check(
        !this.legacyCandidateConflict(prior),
        '旧正式送审版本无法确认；请由所属账户管理员确认后，让执行者正式重提',
        409,
        'candidate_conflict',
      )
    }
    if (action === 'unmigrate') {
      check(taskManager(prior, me), '仅所属账户管理员可撤销迁移', 403, 'admin_only')
      check(
        Object.keys(body).every(k => ['version', 'confirm'].includes(k)) && body.confirm === true,
        '请明确确认撤销迁移',
      )
      check(
        Number.isSafeInteger(body.version) && body.version === prior.version,
        '版本已更改，请勿覆盖后续工作',
        409,
        'stale',
      )
      const snapshot = this.sql(
        'SELECT doc FROM legacy_review_rollback WHERE task=? AND version=?',
        prior.id,
        prior.version,
      )[0]
      check(
        snapshot && prior.legacyMigration && prior.stage === 'active' && !prior.review,
        '迁移后已有任务变更，无法自动撤销',
        409,
        'not_reversible',
      )
      check(
        !this.sql(
          "SELECT 1 FROM wake_jobs WHERE task=? AND state IN ('waiting','queued','running') LIMIT 1",
          prior.id,
        ).length,
        '有唤醒进行中',
        409,
        'wake_busy',
      )
      const restored = decodeTask(snapshot)
      return this.save({ ...restored, version: prior.version + 1, updatedAt: now }, 'unmigrate', me)
    }
    if (action === 'migrate') {
      legacyMigrationReady(prior, me)
      check(
        !this.sql(
          "SELECT 1 FROM wake_jobs WHERE task=? AND state IN ('waiting','queued','running') LIMIT 1",
          prior.id,
        ).length,
        '当前唤醒尚未结束，请待其结束后再预览',
        409,
        'wake_busy',
      )
      const reported = this.discussion.reported(prior, me)
      check(
        body.expectedMessageId === (reported?.messageId ?? 0),
        '候选留言已变化，请重新预览',
        409,
        'stale_message',
      )
    }
    const task = changeTask(prior, action, body, me, this.actors(), now)
    if (action === 'claim') this.defaultOnClaim(task, now)
    if ((prior.archived || prior.stage === 'done') && !task.archived && task.stage !== 'done')
      this.hasCapacity(taskAccount(task))
    return this.save(task, action === 'complete' ? 'submit' : action, me)
  }
  run(cmd: Command, me: Actor, now: number): Input {
    if (cmd.method === 'GET') return this.read(cmd, me, now)
    if (cmd.method !== 'POST') throw new Fault(405, 'method', '不支持此方法')
    const { key, fingerprint } = cmd
    if (
      !key ||
      cmd.path.startsWith('/agents') ||
      cmd.path.startsWith('/accounts') ||
      cmd.path.startsWith('/inbox/') ||
      cmd.path.endsWith('/wake-authorization') ||
      cmd.path.endsWith('/wake-session-reset') ||
      cmd.path.endsWith('/follow')
    )
      return this.mutate(cmd, me, now)
    check(/^[A-Za-z0-9._:-]{1,96}$/.test(key), '无效的 Idempotency-Key')
    this.sql('DELETE FROM retries WHERE expires<=?', now)
    const prev = this.sql('SELECT * FROM retries WHERE actor=? AND request=?', me.id, key)[0]
    if (prev) {
      check(prev.fingerprint === fingerprint, '同一请求编号不能用于不同的操作', 409, 'key_reuse')
      const result = JSON.parse(String(prev.result))
      // A stale successful reply must not re-disclose a task after access is revoked.
      if (result.task?.id) this.task(result.task.id, me)
      if (result.wake?.id) result.wake = this.wake.visible(result.wake.id, me, now)
      if (result.message?.id)
        result.message = this.discussion.message(result.message.id, result.message.taskId, me)
      return { ...result, replayed: true }
    }
    const result = this.mutate(cmd, me, now)
    this.sql(
      'INSERT INTO retries VALUES(?,?,?,?,?)',
      me.id,
      key,
      fingerprint,
      now + day,
      JSON.stringify(result),
    )
    return result
  }
}
