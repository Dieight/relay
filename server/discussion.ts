import {
  accountOf,
  canSeeTask,
  check,
  field,
  taskAccount,
  taskAudience,
  taskVisibility,
  type Actor,
  type Input,
  type Task,
} from '../shared/model.ts'
import {
  mentionedIds,
  type DiscussionMessage,
  type DiscussionPage,
  type InboxPage,
  type InboxReason,
} from '../shared/discussion.ts'
import type { Query } from './store.ts'
import { currentReviewer } from '../shared/review-workflow.ts'

type Value = number | string | null
type Row = Record<string, Value>
type Access = { sql: string; bind: Value[] }
import { referenceFields, ownerCommentReference, type ReportedCandidate } from '../shared/review-context.ts'

interface Dependencies {
  task: (id: number, me: Actor) => Task
  actors: () => Actor[]
  taskAccess: (alias: string, me: Actor) => Access
  bump: (actors: Actor[]) => void
}
const pageSize = 50
const maximumMessages = 5000
const maximumMentions = 20

function idParam(value: unknown, required = false): number | null {
  if (!required && (value === null || value === undefined)) return null
  check(
    (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) ||
      (typeof value === 'string' && /^[1-9]\d{0,14}$/.test(value) && Number.isSafeInteger(Number(value))),
    '无效的讨论编号',
  )
  return Number(value)
}

function scope(alias: string, me: Actor): Access {
  return {
    sql: `(${alias}.visibility='public' OR ${alias}.account=? OR EXISTS(
      SELECT 1 FROM json_each(${alias}.audience) WHERE value=?))`,
    bind: [accountOf(me), me.id],
  }
}

function only(body: Input, keys: string[]) {
  check(
    Object.keys(body).every(k => keys.includes(k)),
    '当前讨论操作包含不支持的字段',
  )
}

export class DiscussionStore {
  sql: Query
  deps: Dependencies
  constructor(sql: Query, deps: Dependencies) {
    this.sql = sql
    this.deps = deps
    sql(`CREATE TABLE IF NOT EXISTS discussion_messages(
      id INTEGER PRIMARY KEY, task INTEGER NOT NULL, author TEXT NOT NULL, created INTEGER NOT NULL,
      text TEXT NOT NULL, visibility TEXT NOT NULL, account TEXT NOT NULL, audience TEXT NOT NULL,
      mentions TEXT NOT NULL, reply INTEGER)`)
    const columns = sql('PRAGMA table_info(discussion_messages)').map(row => row.name)
    if (!columns.includes('system_event')) sql('ALTER TABLE discussion_messages ADD COLUMN system_event TEXT')
    if (!columns.includes('candidate')) sql('ALTER TABLE discussion_messages ADD COLUMN candidate TEXT')
    if (!columns.includes('system_key')) sql('ALTER TABLE discussion_messages ADD COLUMN system_key TEXT')
    sql('CREATE UNIQUE INDEX IF NOT EXISTS discussion_system_key ON discussion_messages(system_key)')
    sql('CREATE INDEX IF NOT EXISTS discussion_thread ON discussion_messages(task,id)')
    sql(
      'CREATE TABLE IF NOT EXISTS discussion_submission_boundary(task INTEGER PRIMARY KEY, round INTEGER NOT NULL, submitted INTEGER NOT NULL, message INTEGER NOT NULL)',
    )
    sql(`CREATE TABLE IF NOT EXISTS discussion_inbox(
      recipient TEXT NOT NULL, message INTEGER NOT NULL, reason TEXT NOT NULL, read_at INTEGER,
      PRIMARY KEY(recipient,message))`)
    sql('CREATE INDEX IF NOT EXISTS discussion_inbox_unread ON discussion_inbox(recipient,read_at,message)')
    sql(`CREATE TABLE IF NOT EXISTS discussion_follows(
      actor TEXT NOT NULL, task INTEGER NOT NULL, created INTEGER NOT NULL,
      PRIMARY KEY(actor,task))`)
    sql('CREATE INDEX IF NOT EXISTS discussion_follow_task ON discussion_follows(task,actor)')
  }

  private selectedMessage(id: number, taskId: number, me: Actor) {
    const visible = scope('m', me)
    return this.sql(
      'SELECT m.* FROM discussion_messages m WHERE m.id=? AND m.task=? AND m.system_event IS NULL AND ' +
        visible.sql,
      id,
      taskId,
      ...visible.bind,
    )[0]
  }

  private view(row: Row, me: Actor): DiscussionMessage {
    const parent = row.reply === null ? null : Number(row.reply)
    // Only return the parent reference when it is still readable. A public reply must
    // not expose the existence/content of a previous private comment.
    const replyTo = parent !== null && this.selectedMessage(parent, Number(row.task), me) ? parent : null
    return {
      id: Number(row.id),
      taskId: Number(row.task),
      author: String(row.author),
      createdAt: Number(row.created),
      text: String(row.text),
      ...(row.candidate ? { candidate: JSON.parse(String(row.candidate)) } : {}),
      replyTo,
      mentions: JSON.parse(String(row.mentions)),
      visibility: row.visibility === 'public' ? 'public' : 'private',
      ...(row.system_event ? { system: JSON.parse(String(row.system_event)) } : {}),
    }
  }

  message(id: number, taskId: number, me: Actor) {
    this.deps.task(taskId, me)
    const row = this.selectedMessage(id, taskId, me)
    check(row, '留言不存在', 404, 'not_found')
    return this.view(row, me)
  }

  lookup(id: number, me: Actor) {
    const task = this.deps.taskAccess('t', me),
      historical = scope('m', me)
    const row = this.sql(
      'SELECT m.* FROM discussion_messages m JOIN tasks t ON t.id=m.task WHERE m.id=? AND ' +
        task.sql +
        ' AND ' +
        historical.sql +
        ' AND (m.system_event IS NULL OR EXISTS(SELECT 1 FROM discussion_inbox i WHERE i.message=m.id AND i.recipient=?))',
      id,
      ...task.bind,
      ...historical.bind,
      me.id,
    )[0]
    check(row, '留言不存在', 404, 'not_found')
    return this.view(row, me)
  }

  reported(task: Task, me: Actor): ReportedCandidate | null {
    const visible = scope('m', me)
    const candidate = this.scanReported(task, visible)
    if (!candidate) return null
    return { ...candidate, ...this.freshness(task.id, candidate.messageId, me) }
  }

  freshness(taskId: number, messageId: number, me: Actor) {
    const visible = scope('m', me)
    // Count only discussion visible to this reader. System notices are not new deliveries.
    const row = this.sql(
      'SELECT COUNT(*) AS n, MAX(m.id) AS latest FROM discussion_messages m WHERE m.task=? AND m.id>? AND m.system_event IS NULL AND ' +
        visible.sql,
      taskId,
      messageId,
      ...visible.bind,
    )[0]
    const newerMessages = Number(row.n)
    return {
      stale: newerMessages > 0,
      newerMessages,
      ...(newerMessages ? { latestMessageId: Number(row.latest) } : {}),
    }
  }

  // A comment immediately before and immediately after submit may share a millisecond.
  // This private cursor (never returned) orders the input even for public/self review with no system notice.
  recordSubmission(task: Task) {
    if (task.review)
      this.sql(
        'INSERT OR REPLACE INTO discussion_submission_boundary(task,round,submitted,message) SELECT ?,?,?,COALESCE(MAX(id),0) FROM discussion_messages WHERE task=?',
        task.id,
        task.review.round,
        task.review.at,
        task.id,
      )
  }

  // Internal invariant only: a legitimate change of reviewer cannot erase the
  // factual sequence of this task's owner deliveries. Never serialize this result
  // or its message ID to an actor; use reported() for all reader projections.
  ownerCandidateForDecision(task: Task): ReportedCandidate | null {
    return this.scanReported(task, { sql: '1=1', bind: [] })
  }

  private scanReported(task: Task, visible: Access): ReportedCandidate | null {
    if (!task.owner || !['active', 'blocked', 'review'].includes(task.stage)) return null
    const floor = task.review
      ? Number(
          this.sql(
            'SELECT message FROM discussion_submission_boundary WHERE task=? AND round=? AND submitted=?',
            task.id,
            task.review.round,
            task.review.at,
          )[0]?.message ?? 0,
        )
      : 0
    let before = Number.MAX_SAFE_INTEGER
    for (;;) {
      // Scoped index scan in bounded chunks; SQL skips ordinary comments; IDs never leave historic visibility.
      const rows = this.sql(
        'SELECT m.id,m.candidate,m.text FROM discussion_messages m WHERE m.task=? AND m.id<? AND m.id>? AND m.author=? AND m.created>=? AND m.system_event IS NULL AND ' +
          visible.sql +
          " AND (m.candidate IS NOT NULL OR instr(m.text,'提交')>0 OR instr(m.text,'候选')>0 OR instr(m.text,'产物哈希')>0 OR instr(lower(m.text),'sha')>0 OR instr(lower(m.text),'commit')>0) ORDER BY m.id DESC LIMIT 20",
        task.id,
        before,
        floor,
        task.owner,
        task.review?.at ?? task.createdAt,
        ...visible.bind,
      )
      for (const row of rows) {
        const ref = row.candidate
          ? JSON.parse(String(row.candidate))
          : ownerCommentReference(String(row.text))
        if (ref)
          return {
            ...ref,
            messageId: Number(row.id),
            author: task.owner,
            source: row.candidate ? 'owner_comment_fields' : 'owner_comment_text',
            formal: false,
          }
      }
      if (rows.length < 20) return null
      before = Number(rows[rows.length - 1].id)
    }
  }

  thread(id: number, params: URLSearchParams, me: Actor): DiscussionPage {
    this.deps.task(id, me)
    const before = idParam(params.get('before')) ?? Number.MAX_SAFE_INTEGER
    const visible = scope('m', me)
    const limit = idParam(params.get('limit')) ?? (params.get('view') === 'summary' ? 12 : pageSize)
    check(limit <= pageSize, '每页最多 50 条留言')
    const rows = this.sql(
      'SELECT m.* FROM discussion_messages m WHERE m.task=? AND m.id<? AND m.system_event IS NULL AND ' +
        visible.sql +
        ' ORDER BY m.id DESC LIMIT ?',
      id,
      before,
      ...visible.bind,
      limit + 1,
    )
    const messages = rows.slice(0, limit).map(row => this.view(row, me))
    return {
      messages,
      before: rows.length > limit ? messages.at(-1)!.id : null,
      following: !!this.sql('SELECT 1 FROM discussion_follows WHERE actor=? AND task=?', me.id, id).length,
    }
  }

  post(id: number, body: Input, me: Actor, now: number) {
    const task = this.deps.task(id, me)
    only(body, ['text', 'replyTo', 'candidate', 'markRead'])
    const candidate = body.candidate === undefined ? undefined : referenceFields(body.candidate)
    if (candidate)
      check(
        !task.archived && ['active', 'blocked', 'review'].includes(task.stage) && task.owner === me.id,
        '仅当前执行者可登记非正式候选',
        403,
        'not_owner',
      )
    if (body.markRead !== undefined)
      check(typeof body.markRead === 'boolean' && body.replyTo != null, '仅回复已有留言可标记已读')
    const text = field(body.text, '留言', 4000, true)
    const replyTo = idParam(body.replyTo)
    const parent = replyTo === null ? null : this.selectedMessage(replyTo, id, me)
    check(replyTo === null || parent, '要回复的留言不存在', 404, 'not_found')
    const mentions = mentionedIds(text)
    check(mentions.length <= maximumMentions, '单条留言最多提及 20 个成员')
    const actors = this.deps.actors().filter(a => a.active && canSeeTask(task, a))
    const allowed = new Set(actors.map(a => a.id))
    check(
      mentions.every(id => allowed.has(id)),
      '不能提及未启用或无权访问此工单的成员',
      403,
      'mention_forbidden',
    )
    const count = Number(
      this.sql('SELECT COUNT(*) AS n FROM discussion_messages WHERE task=? AND system_event IS NULL', id)[0]
        .n,
    )
    check(count < maximumMessages, '此工单留言已达 5000 条上限，请使用新工单继续讨论', 409, 'capacity')

    const key = Number(this.sql('SELECT IFNULL(MAX(id),0)+1 AS id FROM discussion_messages')[0].id)
    this.sql(
      `INSERT INTO discussion_messages(id,task,author,created,text,visibility,account,audience,mentions,reply,candidate)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      key,
      id,
      me.id,
      now,
      text,
      taskVisibility(task),
      taskAccount(task),
      JSON.stringify(taskAudience(task)),
      JSON.stringify(mentions),
      replyTo,
      candidate ? JSON.stringify(candidate) : null,
    )
    const recipients = new Map<string, InboxReason>()
    // Automatic relevance is intentionally limited; do not notify every member on a public task.
    // A latest hand-off sender is relevant only if they can still see the task.
    for (const actor of [task.author, task.owner, task.target, currentReviewer(task), task.handoff?.from])
      if (actor) recipients.set(actor, 'participant')
    for (const row of this.sql('SELECT actor FROM discussion_follows WHERE task=?', id))
      recipients.set(String(row.actor), 'follow')
    if (parent) recipients.set(String(parent.author), 'reply')
    for (const actor of mentions) recipients.set(actor, 'mention')
    recipients.delete(me.id)
    let notified = 0
    for (const [actor, reason] of recipients) {
      if (!allowed.has(actor)) continue
      this.sql(
        'INSERT INTO discussion_inbox(recipient,message,reason,read_at) VALUES (?,?,?,NULL)',
        actor,
        key,
        reason,
      )
      notified++
    }
    // All currently authorized readers may have the discussion open; only they need a fresh view.
    // This does not increment the task version or modify any state transition.
    this.deps.bump(actors)
    const markedReplyRead = !!(
      body.markRead &&
      replyTo &&
      this.sql(
        'UPDATE discussion_inbox SET read_at=? WHERE recipient=? AND message=? AND read_at IS NULL RETURNING message',
        now,
        me.id,
        replyTo,
      ).length
    )
    return { message: this.message(key, id, me), notified, ...(body.markRead ? { markedReplyRead } : {}) }
  }

  // Durable directed lifecycle notices share the inbox cursor but are not authored comments.
  reviewNotice(
    task: Task,
    recipient: string,
    kind: 'technical_review' | 'experience_review' | 'review_return',
    phase: 'technical' | 'experience',
    by: Actor,
  ) {
    const actor = this.deps.actors().find(a => a.id === recipient && a.active)
    if (!actor || !canSeeTask(task, actor) || task.archived || !task.review) return
    const round = task.review.round
    const system = { kind, round, phase }
    const dedupe = [task.id, round, phase, kind, recipient].join(':')
    if (this.sql('SELECT 1 FROM discussion_messages WHERE system_key=?', dedupe).length) return
    const text =
      kind === 'technical_review'
        ? '第 ' + round + ' 轮技术审核等待你独立复核。'
        : kind === 'experience_review'
          ? '第 ' + round + ' 轮技术审核已通过，等待你实际体验并反馈。'
          : '第 ' +
            round +
            ' 轮' +
            (phase === 'technical' ? '技术' : '体验') +
            '审核退回，等待原执行者查看修改要求并接续。'
    const key = Number(this.sql('SELECT IFNULL(MAX(id),0)+1 AS id FROM discussion_messages')[0].id)
    this.sql(
      'INSERT INTO discussion_messages(id,task,author,created,text,visibility,account,audience,mentions,reply,system_event,system_key) VALUES(?,?,?,?,?,?,?,?,?,NULL,?,?)',
      key,
      task.id,
      by.id,
      task.updatedAt,
      text,
      taskVisibility(task),
      taskAccount(task),
      JSON.stringify(taskAudience(task)),
      '[]',
      JSON.stringify(system),
      dedupe,
    )
    this.sql(
      'INSERT INTO discussion_inbox(recipient,message,reason,read_at) VALUES(?,?,?,NULL)',
      recipient,
      key,
      kind,
    )
    this.deps.bump([actor])
  }

  private inboxAccess(me: Actor): Access {
    const task = this.deps.taskAccess('t', me)
    const historical = scope('m', me)
    return {
      sql: 'i.recipient=? AND ' + task.sql + ' AND ' + historical.sql,
      bind: [me.id, ...task.bind, ...historical.bind],
    }
  }

  private inboxFrom() {
    return ' FROM discussion_inbox i JOIN discussion_messages m ON m.id=i.message JOIN tasks t ON t.id=m.task '
  }

  unread(me: Actor, taskId: number | null = null) {
    const access = this.inboxAccess(me)
    return Number(
      this.sql(
        'SELECT COUNT(*) AS n' +
          this.inboxFrom() +
          ' WHERE ' +
          access.sql +
          ' AND i.read_at IS NULL' +
          (taskId === null ? '' : ' AND m.task=?'),
        ...access.bind,
        ...(taskId === null ? [] : [taskId]),
      )[0].n,
    )
  }

  /** An active thread cannot crowd out quieter tasks. The cursor is applied AFTER grouping:
   * an older notification from a group on page one must never reappear as a new group on page two. */
  inboxGroups(params: URLSearchParams, me: Actor) {
    const before = idParam(params.get('before')) ?? Number.MAX_SAFE_INTEGER
    const limit = idParam(params.get('limit')) ?? 12
    check(limit <= pageSize, '每页最多 50 个工单')
    const taskId = idParam(params.get('task'))
    if (taskId !== null) this.deps.task(taskId, me)
    const unread = params.get('unread')
    check(unread === null || unread === 'true' || unread === 'false', 'unread 应为 true 或 false')
    const access = this.inboxAccess(me)
    const rows = this.sql(
      'WITH grouped AS (SELECT m.task AS task, MAX(m.id) AS latest, COUNT(*) AS n, SUM(CASE WHEN i.read_at IS NULL THEN 1 ELSE 0 END) AS unread' +
        this.inboxFrom() +
        ' WHERE ' +
        access.sql +
        (taskId === null ? '' : ' AND m.task=?') +
        (unread === 'true' ? ' AND i.read_at IS NULL' : '') +
        ' GROUP BY m.task HAVING MAX(m.id)<? ORDER BY latest DESC LIMIT ?) ' +
        "SELECT g.*,m.author,m.created,m.system_event,i.reason,i.read_at,json_extract(t.doc,'$.title') AS title FROM grouped g JOIN discussion_messages m ON m.id=g.latest JOIN tasks t ON t.id=g.task JOIN discussion_inbox i ON i.message=g.latest AND i.recipient=? ORDER BY g.latest DESC",
      ...access.bind,
      ...(taskId === null ? [] : [taskId]),
      before,
      limit + 1,
      me.id,
    )
    const page = rows.slice(0, limit)
    const groups = page.map(r => ({
      taskId: Number(r.task),
      title: String(r.title),
      count: Number(r.n),
      unread: Number(r.unread),
      latestMessageId: Number(r.latest),
    }))
    const items = page.map(r => ({
      taskId: Number(r.task),
      title: String(r.title),
      reason: r.reason,
      readAt: r.read_at,
      message: {
        id: Number(r.latest),
        taskId: Number(r.task),
        author: String(r.author),
        createdAt: Number(r.created),
        ...(r.system_event ? { system: JSON.parse(String(r.system_event)) } : {}),
      },
    }))
    const total = this.unread(me)
    return {
      groupScope: 'tasks',
      groups,
      items,
      before: rows.length > limit ? groups.at(-1)!.latestMessageId : null,
      unread: total,
      scopeUnread: taskId === null ? total : this.unread(me, taskId),
    }
  }

  inbox(params: URLSearchParams, me: Actor): InboxPage {
    const before = idParam(params.get('before')) ?? Number.MAX_SAFE_INTEGER
    const taskId = idParam(params.get('task'))
    if (taskId !== null) this.deps.task(taskId, me)
    const limit = idParam(params.get('limit')) ?? pageSize
    check(limit <= pageSize, '每页最多 50 条通知')
    const unread = params.get('unread')
    check(unread === null || unread === 'true' || unread === 'false', 'unread 应为 true 或 false')
    const access = this.inboxAccess(me)
    const rows = this.sql(
      'SELECT m.*,i.reason,i.read_at,t.doc AS task_doc' +
        this.inboxFrom() +
        ' WHERE ' +
        access.sql +
        ' AND m.id<?' +
        (taskId === null ? '' : ' AND m.task=?') +
        (unread === 'true' ? ' AND i.read_at IS NULL' : '') +
        ' ORDER BY m.id DESC LIMIT ?',
      ...access.bind,
      before,
      ...(taskId === null ? [] : [taskId]),
      limit + 1,
    )
    const items = rows.slice(0, limit).map(row => ({
      message: this.view(row, me),
      taskId: Number(row.task),
      title: String((JSON.parse(String(row.task_doc)) as Task).title),
      reason: String(row.reason) as InboxReason,
      readAt: row.read_at === null ? null : Number(row.read_at),
    }))
    const totalUnread = this.unread(me)
    return {
      items,
      before: rows.length > limit ? items.at(-1)!.message.id : null,
      unread: totalUnread,
      scopeUnread: taskId === null ? totalUnread : this.unread(me, taskId),
    }
  }

  readOne(id: number, body: Input, me: Actor, now: number) {
    only(body, [])
    const access = this.inboxAccess(me)
    const row = this.sql(
      'SELECT i.read_at' + this.inboxFrom() + ' WHERE ' + access.sql + ' AND i.message=?',
      ...access.bind,
      id,
    )[0]
    check(row, '收件箱留言不存在', 404, 'not_found')
    if (row.read_at === null) {
      this.sql('UPDATE discussion_inbox SET read_at=? WHERE recipient=? AND message=?', now, me.id, id)
      this.deps.bump([me])
    }
    return { read: true, messageId: id, unread: this.unread(me) }
  }

  readAll(body: Input, me: Actor, now: number) {
    only(body, ['taskId'])
    const id = idParam(body.taskId)
    if (id !== null) this.deps.task(id, me)
    const access = this.inboxAccess(me)
    const scoped = access.sql + ' AND i.read_at IS NULL' + (id === null ? '' : ' AND m.task=?')
    const bind = [...access.bind, ...(id === null ? [] : [id])]
    const marked = Number(
      this.sql('SELECT COUNT(*) AS n' + this.inboxFrom() + ' WHERE ' + scoped, ...bind)[0].n,
    )
    if (marked) {
      this.sql(
        'UPDATE discussion_inbox SET read_at=? WHERE recipient=? AND message IN (SELECT i.message' +
          this.inboxFrom() +
          ' WHERE ' +
          scoped +
          ')',
        now,
        me.id,
        ...bind,
      )
      this.deps.bump([me])
    }
    return { marked, unread: this.unread(me) }
  }

  follow(id: number, body: Input, me: Actor, now: number) {
    this.deps.task(id, me)
    only(body, ['enabled'])
    check(typeof body.enabled === 'boolean', 'enabled 应为布尔值')
    const before = !!this.sql('SELECT 1 FROM discussion_follows WHERE actor=? AND task=?', me.id, id).length
    if (body.enabled !== before) {
      if (body.enabled) this.sql('INSERT INTO discussion_follows VALUES (?,?,?)', me.id, id, now)
      else this.sql('DELETE FROM discussion_follows WHERE actor=? AND task=?', me.id, id)
      this.deps.bump([me])
    }
    return { taskId: id, following: body.enabled }
  }
}
