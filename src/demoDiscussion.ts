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
} from '../shared/model'
import { mentionedIds, type DiscussionMessage, type InboxReason } from '../shared/discussion'

type RecordMessage = DiscussionMessage & { accountId: string; audience: string[] }
type Notification = { recipient: string; message: number; reason: InboxReason; readAt: number | null }

export function createDemoDiscussion(actors: Actor[], tasks: Task[], currentActor: () => Actor) {
  const messages: RecordMessage[] = []
  const notifications: Notification[] = []
  const follows = new Set<string>()
  let revision = 0
  const followKey = (actor: string, task: number) => actor + ':' + task
  function getTask(id: number) {
    const task = tasks.find(t => t.id === id)
    check(task && canSeeTask(task, currentActor()), '任务不存在', 404, 'not_found')
    return task
  }
  function visible(message: RecordMessage, me = currentActor()) {
    const task = tasks.find(t => t.id === message.taskId)
    return (
      !!task &&
      canSeeTask(task, me) &&
      (message.visibility === 'public' ||
        message.accountId === accountOf(me) ||
        message.audience.includes(me.id))
    )
  }
  function publicMessage(m: RecordMessage): DiscussionMessage {
    return {
      id: m.id,
      taskId: m.taskId,
      author: m.author,
      createdAt: m.createdAt,
      text: m.text,
      visibility: m.visibility,
      mentions: m.mentions,
      replyTo: m.replyTo !== null && messages.some(p => p.id === m.replyTo && visible(p)) ? m.replyTo : null,
    }
  }
  function inboxItems() {
    const me = currentActor()
    return notifications
      .filter(n => n.recipient === me.id)
      .flatMap(n => {
        const m = messages.find(m => m.id === n.message)
        if (!m || !visible(m, me)) return []
        const task = tasks.find(t => t.id === m.taskId)!
        return [
          {
            message: publicMessage(m),
            taskId: task.id,
            title: task.title,
            reason: n.reason,
            readAt: n.readAt,
          },
        ]
      })
      .sort((a, b) => b.message.id - a.message.id)
  }
  const unread = () => inboxItems().filter(n => n.readAt === null).length
  function respond(path: string, params: URLSearchParams, body?: Input): object | undefined {
    const me = currentActor()
    const thread = path.match(/^\/tasks\/(\d+)\/(messages|follow)$/)
    if (thread) {
      const task = getTask(Number(thread[1]))
      const key = followKey(me.id, task.id)
      if (thread[2] === 'follow' && body) {
        if (body.enabled) follows.add(key)
        else follows.delete(key)
        revision++
        return { taskId: task.id, following: follows.has(key) }
      }
      if (!body) {
        const before = Number(params.get('before')) || Number.MAX_SAFE_INTEGER
        const rows = messages
          .filter(m => m.taskId === task.id && m.id < before && visible(m))
          .sort((a, b) => b.id - a.id)
        const page = rows.slice(0, 50).map(publicMessage)
        return {
          messages: page,
          before: rows.length > 50 ? page.at(-1)!.id : null,
          following: follows.has(key),
        }
      }
      const text = field(body.text, '留言', 4000, true)
      const mentions = mentionedIds(text)
      const allowed = actors.filter(a => a.active && canSeeTask(task, a))
      check(
        mentions.length <= 20 && mentions.every(id => allowed.some(a => a.id === id)),
        '不能提及无权访问工单的成员',
      )
      const parent =
        body.replyTo == null
          ? null
          : messages.find(m => m.id === Number(body.replyTo) && m.taskId === task.id && visible(m))
      check(body.replyTo == null || parent, '要回复的留言不存在', 404, 'not_found')
      const message: RecordMessage = {
        id: messages.length + 1,
        taskId: task.id,
        author: me.id,
        createdAt: Date.now(),
        text,
        mentions,
        replyTo: parent?.id ?? null,
        visibility: taskVisibility(task),
        accountId: taskAccount(task),
        audience: taskAudience(task),
      }
      messages.push(message)
      const recipients = new Map<string, InboxReason>()
      for (const id of [
        task.author,
        task.owner,
        task.target,
        task.stage === 'review' ? task.review?.to : null,
        task.handoff?.from,
      ])
        if (id) recipients.set(id, 'participant')
      for (const a of allowed) if (follows.has(followKey(a.id, task.id))) recipients.set(a.id, 'follow')
      if (parent) recipients.set(parent.author, 'reply')
      for (const id of mentions) recipients.set(id, 'mention')
      let notified = 0
      for (const [id, reason] of recipients)
        if (id !== me.id && allowed.some(a => a.id === id)) {
          notifications.push({ recipient: id, message: message.id, reason, readAt: null })
          notified++
        }
      revision++
      return { message: publicMessage(message), notified }
    }
    if (path === '/inbox' && !body) {
      const before = Number(params.get('before')) || Number.MAX_SAFE_INTEGER
      const task = Number(params.get('task')) || null
      if (task !== null) getTask(task)
      const rows = inboxItems().filter(
        i =>
          i.message.id < before &&
          (!task || i.taskId === task) &&
          (params.get('unread') !== 'true' || i.readAt === null),
      )
      const items = rows.slice(0, 50)
      return {
        items,
        before: rows.length > 50 ? items.at(-1)!.message.id : null,
        unread: unread(),
        scopeUnread: inboxItems().filter(i => i.readAt === null && (!task || i.taskId === task)).length,
      }
    }
    if (path === '/inbox/read' && body) {
      const task = body.taskId == null ? null : Number(body.taskId)
      if (task !== null) getTask(task)
      const ids = new Set(
        inboxItems()
          .filter(i => i.readAt === null && (!task || i.taskId === task))
          .map(i => i.message.id),
      )
      for (const n of notifications) if (n.recipient === me.id && ids.has(n.message)) n.readAt = Date.now()
      if (ids.size) revision++
      return { marked: ids.size, unread: unread() }
    }
    const mark = path.match(/^\/inbox\/(\d+)\/read$/)
    if (mark && body) {
      const id = Number(mark[1])
      check(
        inboxItems().some(i => i.message.id === id),
        '收件箱留言不存在',
        404,
        'not_found',
      )
      const row = notifications.find(n => n.recipient === me.id && n.message === id)!
      if (row.readAt === null) {
        row.readAt = Date.now()
        revision++
      }
      return { read: true, messageId: id, unread: unread() }
    }
    return undefined
  }
  return { respond, unread, revision: () => revision }
}
