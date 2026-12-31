import {
  accountOf,
  admin,
  check,
  homeAccount,
  taskAccount,
  taskVisibility,
  type Actor,
  type Input,
  type Task,
} from '../shared/model.ts'
import type { Query } from './store.ts'

type Row = Record<string, string | number | null>
const reasons = [
  'delivered',
  'disabled_app',
  'disabled_user',
  'disabled_policy',
  'unsupported',
  'unconfirmed',
  'windows_error',
  'interrupted',
]
const message = (row: Row) => ({
  id: Number(row.id),
  taskId: Number(row.task),
  version: Number(row.version),
  round: Number(row.round),
  state: row.node,
})

// One notification-only credential. No browser sessions, task body, project
// paths, model grants or task mutation endpoints are available to this device.
export class NoticeStore {
  private db: Query
  constructor(sql: Query) {
    this.db = sql
    sql(
      'CREATE TABLE IF NOT EXISTS notice_device(singleton INTEGER PRIMARY KEY CHECK(singleton=1), digest TEXT NOT NULL, generation TEXT NOT NULL)',
    )
    sql(`CREATE TABLE IF NOT EXISTS notice_queue(
      id INTEGER PRIMARY KEY AUTOINCREMENT,task INTEGER NOT NULL,version INTEGER NOT NULL,round INTEGER NOT NULL,
      node TEXT NOT NULL, created INTEGER NOT NULL, run TEXT UNIQUE, status TEXT NOT NULL, updated INTEGER NOT NULL,
      UNIQUE(task,version,round))`)
    sql('CREATE INDEX IF NOT EXISTS notice_status ON notice_queue(status,id)')
  }
  pair(digest: string, ownerHash: string, replace: boolean) {
    check(
      replace || !this.db('SELECT 1 FROM notice_device WHERE generation=?', ownerHash).length,
      '终审通知接收端已配对，请核对后再明确更换',
      409,
      'already_paired',
    )
    this.db('INSERT OR REPLACE INTO notice_device VALUES(1,?,?)', digest, ownerHash)
    return { paired: true }
  }
  unpair() {
    this.db('DELETE FROM notice_device')
    return { paired: false }
  }
  authorized(digest: string, ownerHash: string) {
    return !!this.db('SELECT 1 FROM notice_device WHERE digest=? AND generation=?', digest, ownerHash).length
  }
  private watched(t: Task) {
    return (
      taskAccount(t) === homeAccount &&
      taskVisibility(t) === 'private' &&
      !t.archived &&
      (!!this.db('SELECT 1 FROM discussion_follows WHERE actor=? AND task=?', admin.id, t.id).length ||
        t.workflow?.experience?.to === admin.id)
    )
  }
  changed(t: Task, action: string) {
    this.db(
      "UPDATE notice_queue SET status='obsolete' WHERE task=? AND status IN ('pending','sending') AND version!=?",
      t.id,
      t.version,
    )
    if (!['approve', 'experienceapprove', 'submit'].includes(action) || !this.watched(t)) return
    const r = t.review
    if (
      !r ||
      r.mode !== 'independent' ||
      r.decision !== 'approved' ||
      !r.decidedBy ||
      r.decidedBy === r.by ||
      r.decidedBy === t.owner ||
      (t.workflow && !r.verification)
    )
      return
    let node
    if (
      t.stage === 'review' &&
      t.reviewPhase === 'experience' &&
      t.experienceReview?.to === admin.id &&
      !t.experienceReview.decision
    ) {
      node = t.experienceReview.method
    } else if (
      t.stage === 'done' &&
      (!t.workflow?.experience ||
        (t.experienceReview?.experienced && t.experienceReview.decision === 'approved'))
    )
      node = 'release'
    else return
    this.db(
      "INSERT OR IGNORE INTO notice_queue(task,version,round,node,created,status,updated) VALUES(?,?,?,?,?,'pending',?)",
      t.id,
      t.version,
      r.round,
      node,
      t.updatedAt,
      t.updatedAt,
    )
  }
  unfollow(id: number) {
    this.db(
      "UPDATE notice_queue SET status='obsolete' WHERE task=? AND status IN ('pending','sending') AND NOT EXISTS (SELECT 1 FROM tasks WHERE id=? AND json_extract(doc,'$.workflow.experience.to')='admin')",
      id,
      id,
    )
  }
  private expire(now: number) {
    this.db("UPDATE notice_queue SET status='interrupted' WHERE status='sending' AND updated<?", now - 120000)
    this.db('DELETE FROM notice_queue WHERE created<?', now - 30 * 86400000)
  }
  private current(row: Row) {
    const t = JSON.parse(String(row.doc)) as Task
    return t.version === row.version && t.review?.round === row.round && this.watched(t)
  }
  deliver(path: string, body: Input, now: number) {
    this.expire(now)
    const run = body.run
    check(typeof run === 'string' && /^[a-f0-9]{32}$/.test(run), '无效通知批次')
    if (path === '/notice-device/finish') {
      check(
        Number.isSafeInteger(body.id) && typeof body.status === 'string' && reasons.includes(body.status),
        '无效通知回执',
      )
      const row = this.db('SELECT * FROM notice_queue WHERE run=? AND id=?', run, Number(body.id))[0]
      check(row, '该通知已失效', 409, 'stale_notice')
      if (row.status === 'sending')
        this.db('UPDATE notice_queue SET status=?,updated=? WHERE id=?', body.status, now, Number(body.id))
      return { recorded: true }
    }
    check(path === '/notice-device/next', '通知接口不存在', 404, 'not_found')
    const existing = this.db(
      'SELECT n.*,t.doc FROM notice_queue n JOIN tasks t ON t.id=n.task WHERE n.run=?',
      run,
    )[0]
    if (existing)
      return { notice: existing.status === 'sending' && this.current(existing) ? message(existing) : null }
    // Reserve before display. A crash can result in an unconfirmed notice, but
    // never in a second display by a competing poller or a restarted worker.
    for (const row of this.db(
      "SELECT n.*,t.doc FROM notice_queue n JOIN tasks t ON t.id=n.task WHERE n.status='pending' ORDER BY n.id LIMIT 20",
    )) {
      if (!this.current(row)) {
        this.db("UPDATE notice_queue SET status='obsolete' WHERE id=?", Number(row.id))
        continue
      }
      this.db("UPDATE notice_queue SET status='sending',run=?,updated=? WHERE id=?", run, now, Number(row.id))
      return { notice: message(row) }
    }
    return { notice: null }
  }
  fallback(me: Actor, now: number) {
    if (accountOf(me) !== homeAccount || !(me.id === admin.id || (me.id === 'dot' && me.role === 'agent')))
      return []
    this.expire(now)
    return this.db(
      `SELECT n.*,t.doc FROM notice_queue n JOIN tasks t ON t.id=n.task
      WHERE n.status NOT IN ('delivered','obsolete','sending') AND (n.status!='pending' OR n.created<?)
      ORDER BY n.id DESC LIMIT 30`,
      now - 120000,
    )
      .filter(row => this.current(row))
      .map(r => ({ ...message(r), reason: r.status }))
  }
}
