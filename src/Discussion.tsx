import { displayHandle } from '../shared/model'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Bell, BellOff, Inbox, MessageCircle, Reply, Send } from 'lucide-react'
import { canSeeTask, Fault, taskVisibility, type Task } from '../shared/model'
import {
  inboxReasonLabels,
  type DiscussionMessage,
  type DiscussionPage,
  type InboxPage as InboxResult,
} from '../shared/discussion'
import { describe } from './api'
import { useHub } from './context'
import { Member, stamp } from './visuals'
import './discussion.css'
import { readingHash } from './reading'

function MessageView({ message, onReply }: { message: DiscussionMessage; onReply?: () => void }) {
  const {
    board: { actors },
  } = useHub()
  return (
    <article
      className="discussion-message"
      aria-label={(message.system ? '系统通知 #' : '留言 #') + message.id}
    >
      <header>
        {message.system ? <strong>Relay 系统通知</strong> : <Member actors={actors} id={message.author} />}
        <span className="discussion-meta">
          {message.system
            ? '第 ' + message.system.round + ' 轮 · 定向提醒'
            : '@' +
              displayHandle(message.author) +
              ' · #' +
              message.id +
              ' · ' +
              (message.visibility === 'private' ? '留言时私有' : '留言时公开')}{' '}
          · {stamp(message.createdAt)}
        </span>
      </header>
      {message.replyTo !== null && <span className="discussion-meta">回复留言 #{message.replyTo}</span>}
      <p>{message.text}</p>
      {onReply && (
        <button
          type="button"
          className="link discussion-reply"
          title={'回复留言 #' + message.id}
          onClick={onReply}
        >
          <Reply size={14} /> 回复
        </button>
      )}
    </article>
  )
}

export function Discussion({ task }: { task: Task }) {
  const {
    board: { me, actors, revision },
    preview,
    request,
    refresh,
  } = useHub()
  const [data, setData] = useState<{ revision: number; actor: string; page: DiscussionPage } | null>(null)
  const [text, setText] = useState('')
  // Keep the intent to reply independent of any particular authorized page.
  const [replyId, setReplyId] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [more, setMore] = useState(false)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [denied, setDenied] = useState(false)
  const last = useRef({ payload: '', key: '' })
  const input = useRef<HTMLTextAreaElement>(null)
  const historyFloor = useRef<{ scope: string; id: number } | null>(null)
  const path = '/tasks/' + task.id
  const scope = me.id + '\u0000' + path
  const current = data?.revision === revision && data.actor === me.id ? data.page : null
  const liveView = useRef({ scope, revision, data })
  liveView.current = { scope, revision, data }
  // Only an authorized, freshly loaded message supplies display metadata or permission to send.
  const reply = replyId === null ? null : (current?.messages.find(message => message.id === replyId) ?? null)
  const replyReady = replyId === null || reply !== null
  function retainHistoryThrough(id: number) {
    const prior = historyFloor.current
    historyFloor.current = { scope, id: prior?.scope === scope ? Math.min(prior.id, id) : id }
  }
  // Drop cached messages in the same render in which the view is invalidated.
  // Keep the local composer mounted across authorized revisions; new messages must not steal focus.
  useEffect(() => {
    let active = true
    const floor = historyFloor.current?.scope === scope ? historyFloor.current.id : null
    async function refreshWindow() {
      const latest = await request<DiscussionPage>(path + '/messages')
      if (!active) return
      const messages = [...latest.messages]
      let before = latest.before
      // Re-authorize the entire user-loaded window, not merely latest 50. Cursors
      // descend, so each page is disjoint and no prior private cache is reused.
      while (active && floor !== null && before !== null && before > floor) {
        const cursor = before
        const older = await request<DiscussionPage>(path + '/messages?before=' + cursor)
        if (!active) return
        if (older.before !== null && older.before >= cursor) throw new Error('讨论分页未向前推进，请重试')
        messages.push(...older.messages)
        before = older.before
      }
      if (active) {
        setData({ revision, actor: me.id, page: { ...latest, messages, before } })
        setError('')
        setDenied(false)
      }
    }
    refreshWindow().catch(err => {
      if (!active) return
      setData(null)
      setError(describe(err))
      if (err instanceof Fault && (err.status === 401 || err.status === 403 || err.status === 404)) {
        setDenied(true)
        setText('')
        setReplyId(null)
        historyFloor.current = null
        last.current = { payload: '', key: '' }
      }
    })
    return () => {
      active = false
    }
  }, [path, revision, me.id, scope, request, retry])
  useEffect(() => {
    setDenied(false)
    setReplyId(null)
    historyFloor.current = null
    setText('')
    last.current = { payload: '', key: '' }
  }, [me.id, path])

  async function loadEarlier() {
    if (!current?.before || more) return
    setMore(true)
    const previous = data
    try {
      const page = await request<DiscussionPage>(path + '/messages?before=' + current.before)
      if (
        liveView.current.scope !== scope ||
        liveView.current.revision !== revision ||
        liveView.current.data !== previous
      )
        return
      const floor = page.messages.at(-1)?.id
      if (floor !== undefined) retainHistoryThrough(floor)
      setData(old =>
        old === previous
          ? { revision, actor: me.id, page: { ...page, messages: [...current.messages, ...page.messages] } }
          : old,
      )
    } catch (err) {
      if (liveView.current.scope !== scope || liveView.current.revision !== revision) return
      setError(describe(err))
      if (err instanceof Fault && (err.status === 401 || err.status === 403 || err.status === 404)) {
        setData(null)
        setDenied(true)
        setReplyId(null)
        historyFloor.current = null
        setText('')
        last.current = { payload: '', key: '' }
      }
    } finally {
      setMore(false)
    }
  }

  async function send(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy || denied || !text.trim() || !current || !replyReady) return
    const body = { text, ...(replyId === null ? {} : { replyTo: replyId }) }
    const serialized = JSON.stringify(body)
    if (last.current.payload !== serialized) last.current = { payload: serialized, key: crypto.randomUUID() }
    setBusy(true)
    setError('')
    try {
      await request(path + '/messages', body, last.current.key)
      setText('')
      setReplyId(null)
      last.current = { payload: '', key: '' }
      await refresh(true)
      setRetry(n => n + 1)
    } catch (err) {
      setError(describe(err))
      // A server rejection between revalidation and send may be an expired
      // parent or revoked task. Recheck without ever converting the draft.
      if (err instanceof Fault && (err.status === 401 || err.status === 403 || err.status === 404)) {
        setData(null)
        setRetry(n => n + 1)
      }
    } finally {
      setBusy(false)
    }
  }

  async function follow() {
    if (!current || busy) return
    setBusy(true)
    setError('')
    try {
      await request(path + '/follow', { enabled: !current.following })
      await refresh(true)
      setRetry(n => n + 1)
    } catch (err) {
      setError(describe(err))
    } finally {
      setBusy(false)
    }
  }

  const choices = actors.filter(a => a.active && a.id !== me.id && canSeeTask(task, a))
  return (
    <section className="task-discussion" aria-label="工单讨论">
      <header className="discussion-heading">
        <h3>
          <MessageCircle size={16} /> 工单讨论
        </h3>
        <a className="read-discussion" href={readingHash(preview, task.id, 'discussion')}>
          大字看讨论
        </a>
        <button type="button" className="link" disabled={busy || !current} onClick={follow}>
          {current?.following ? <BellOff size={15} /> : <Bell size={15} />}
          {current?.following ? '取消关注' : '关注讨论'}
        </button>
      </header>
      <p className="discussion-hint">
        {taskVisibility(task) === 'private'
          ? '私有留言仅当前获准成员可见，旧私有历史不会因公开工单而开放。'
          : '公开工单的新留言对已登录账户可见，请勿填写密钥。'}{' '}
        留言和关注不会领取工单或修改阶段。
        {me.role === 'admin' &&
          task.visibility === 'private' &&
          task.reviewPlan?.mode === 'independent' &&
          '关注后，已配对的 Windows 接收端会提醒你查看终审结果。'}
      </p>
      {error && (
        <div className="error" role="alert">
          {error}{' '}
          <button type="button" className="link" onClick={() => setRetry(n => n + 1)}>
            重试
          </button>
        </div>
      )}
      {!current && !error && <p className="loading">正在读取讨论…</p>}
      {current && (
        <>
          {current.before && (
            <button className="btn load-more" type="button" disabled={more} onClick={loadEarlier}>
              加载更早的留言
            </button>
          )}
          {current.messages.length ? (
            <div className="discussion-list">
              {[...current.messages].reverse().map(message => (
                <MessageView
                  key={message.id}
                  message={message}
                  onReply={() => {
                    retainHistoryThrough(message.id)
                    setReplyId(message.id)
                    input.current?.focus()
                  }}
                />
              ))}
            </div>
          ) : (
            <p className="empty-row">还没有留言。可以直接提问、同步进度或请成员协助。</p>
          )}
        </>
      )}
      {!denied && canSeeTask(task, me) && (
        <form className="discussion-form" onSubmit={send}>
          {replyId !== null && (
            <div className="discussion-replying" role="status">
              <span>
                {reply
                  ? `回复 @${displayHandle(reply.author)} 的留言 #${reply.id}`
                  : current
                    ? '原留言当前不可读取；请重新选择回复对象，或明确取消回复后发送普通留言。'
                    : '正在重新核对回复对象，草稿保留…'}
              </span>
              <button type="button" className="link" disabled={busy} onClick={() => setReplyId(null)}>
                取消回复
              </button>
            </div>
          )}
          <textarea
            ref={input}
            aria-label="工单留言"
            name="comment"
            placeholder="写下问题或信息，使用 @成员标识 提及有权查看的成员…"
            rows={3}
            required
            maxLength={4000}
            value={text}
            onChange={e => setText(e.target.value)}
            disabled={busy}
          />
          <div className="discussion-actions">
            {choices.length > 0 && (
              <label className="discussion-mention">
                提及
                <select
                  aria-label="提及成员"
                  value=""
                  disabled={busy || !current}
                  onChange={e => {
                    const id = e.target.value
                    if (id) {
                      setText(v =>
                        (v + (v && !/\s$/.test(v) ? ' ' : '') + '@' + displayHandle(id) + ' ').slice(0, 4000),
                      )
                      input.current?.focus()
                    }
                  }}
                >
                  <option value="">@成员</option>
                  {choices.map(a => (
                    <option key={a.id} value={a.id}>
                      {a.name} (@{displayHandle(a.id)})
                    </option>
                  ))}
                </select>
              </label>
            )}
            <button className="btn primary" disabled={busy || !current || !replyReady || !text.trim()}>
              <Send size={15} /> 发送留言
            </button>
          </div>
        </form>
      )}
    </section>
  )
}

export function InboxPage() {
  const {
    board: { revision, me },
    request,
    refresh,
    view,
  } = useHub()
  const [unreadOnly, setUnreadOnly] = useState(true)
  const [taskFilter, setTaskFilter] = useState('')
  const [appliedTask, setAppliedTask] = useState('')
  const [data, setData] = useState<{
    revision: number
    actor: string
    filter: string
    page: InboxResult
  } | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [retry, setRetry] = useState(0)
  const query = new URLSearchParams({
    unread: String(unreadOnly),
    ...(appliedTask ? { task: appliedTask } : {}),
  }).toString()
  const current =
    data?.revision === revision && data.actor === me.id && data.filter === query ? data.page : null
  // Legacy servers only sent the global unread count. Never label it as a scoped count.
  // If the entire old page range fits, the local count is exact; otherwise mark it unknown.
  const scopeUnread = current
    ? (current.scopeUnread ??
      (!appliedTask
        ? current.unread
        : current.before === null
          ? current.items.filter(item => item.readAt === null).length
          : null))
    : null
  const canMarkScope = !!current && (scopeUnread === null ? current.unread > 0 : scopeUnread > 0)

  useEffect(() => {
    let active = true
    request<InboxResult>('/inbox?' + query)
      .then(page => {
        if (active) {
          setData({ revision, actor: me.id, filter: query, page })
          setError('')
        }
      })
      .catch(err => {
        if (active) {
          setData(null)
          setError(describe(err))
        }
      })
    return () => {
      active = false
    }
  }, [revision, me.id, query, request, retry])

  async function loadEarlier() {
    if (!current?.before || busy) return
    const previous = data
    setBusy(true)
    try {
      const page = await request<InboxResult>('/inbox?' + query + '&before=' + current.before)
      setData(old =>
        old === previous
          ? {
              revision,
              actor: me.id,
              filter: query,
              page: { ...page, items: [...current.items, ...page.items] },
            }
          : old,
      )
    } catch (err) {
      setError(describe(err))
    } finally {
      setBusy(false)
    }
  }

  async function mark(id: number, task?: number) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await request('/inbox/' + id + '/read', {})
      await refresh(true)
      if (task !== undefined) view(task)
    } catch (err) {
      setError(describe(err))
      await refresh(true)
    } finally {
      setBusy(false)
    }
  }

  async function markAll() {
    if (!current || busy) return
    setBusy(true)
    setError('')
    try {
      await request('/inbox/read', appliedTask ? { taskId: Number(appliedTask) } : {})
      await refresh(true)
    } catch (err) {
      setError(describe(err))
      await refresh(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="content-area">
      <section className="sheet personal-inbox" aria-label="个人消息收件箱">
        <div className="sheet-head">
          <Inbox size={18} />
          <h2>我的消息收件箱</h2>
          <span>
            {current
              ? appliedTask
                ? `当前工单 ${scopeUnread === null ? '未读数待确认' : scopeUnread + ' 条未读'} · 全部 ${current.unread} 条未读`
                : `全部 ${current.unread} 条未读`
              : '读取未读数…'}
          </span>
        </div>
        <p className="sheet-detail">
          提及、回复、与当前职责有关的工单和已关注讨论会进入这里。打开工单或标记已读不会领取任务。
        </p>
        <div className="inbox-toolbar">
          <div className="switcher" aria-label="收件箱筛选">
            <button aria-pressed={unreadOnly} onClick={() => setUnreadOnly(true)}>
              未读
            </button>
            <button aria-pressed={!unreadOnly} onClick={() => setUnreadOnly(false)}>
              全部
            </button>
          </div>
          <form
            onSubmit={e => {
              e.preventDefault()
              setAppliedTask(taskFilter)
            }}
          >
            <input
              type="number"
              min="1"
              aria-label="按工单编号筛选"
              value={taskFilter}
              onChange={e => setTaskFilter(e.target.value)}
              placeholder="工单编号"
            />
            <button className="btn small">筛选</button>
            {appliedTask && (
              <button
                className="link"
                type="button"
                onClick={() => {
                  setTaskFilter('')
                  setAppliedTask('')
                }}
              >
                清除
              </button>
            )}
          </form>
          <button className="btn small" disabled={busy || !canMarkScope} onClick={markAll}>
            当前范围全部已读
          </button>
        </div>
        {error && (
          <div className="error" role="alert">
            {error}{' '}
            <button className="link" onClick={() => setRetry(n => n + 1)}>
              重试
            </button>
          </div>
        )}
        {!current && !error && <p className="loading">正在读取收件箱…</p>}
        {current && (
          <>
            {!current.items.length ? (
              <p className="empty-row">此范围没有{unreadOnly ? '未读' : ''}消息。</p>
            ) : (
              current.items.map(item => (
                <article
                  key={item.message.id}
                  className={'inbox-entry ' + (item.readAt === null ? 'unread' : '')}
                >
                  <header>
                    <strong>
                      #{item.taskId} {item.title}
                    </strong>
                    <span className="discussion-meta">
                      {inboxReasonLabels[item.reason]} · {item.readAt === null ? '未读' : '已读'}
                    </span>
                  </header>
                  <MessageView message={item.message} />
                  <div className="discussion-actions">
                    {item.readAt === null && (
                      <button className="btn small" disabled={busy} onClick={() => mark(item.message.id)}>
                        标为已读
                      </button>
                    )}
                    <button
                      className="btn small"
                      disabled={busy}
                      onClick={() =>
                        item.readAt === null ? mark(item.message.id, item.taskId) : view(item.taskId)
                      }
                    >
                      打开工单
                    </button>
                  </div>
                </article>
              ))
            )}
            {current.before && (
              <button className="btn load-more" disabled={busy} onClick={loadEarlier}>
                加载更早消息
              </button>
            )}
          </>
        )}
      </section>
    </div>
  )
}
