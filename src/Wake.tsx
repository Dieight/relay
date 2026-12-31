import { displayHandle } from '../shared/model'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Zap, RotateCw, ChevronDown, ShieldCheck, ArrowRight, Send } from 'lucide-react'
import type { Task } from '../shared/model'
import {
  canTakeOver,
  canStartDirected,
  inFlight,
  isWakeAgent,
  wakeActor,
  wakeLabels,
  wakeOpen,
  wakeTask,
  type WakeList,
  type Wake,
  type SessionMode,
  sessionLabels,
} from '../shared/wake'
import { describe } from './api'
import { stamp } from './visuals'
import { useHub } from './context'
import './wake.css'
import { readingHash } from './reading'

export function WakePanel({ task }: { task: Task }) {
  const {
    board: { me },
    preview,
  } = useHub()
  if (preview || !wakeActor(me) || !wakeTask(task)) return null
  return <Panel key={me.id + '/' + task.id} task={task} />
}

function Panel({ task }: { task: Task }) {
  const {
    board: { revision, me },
    notify,
    refresh,
    request,
  } = useHub()
  const path = '/tasks/' + task.id
  const [loaded, setLoaded] = useState<{ data: WakeList; rev: number } | null>(null)
  const [retry, reload] = useState(0)
  const [older, before] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const [text, changeText] = useState('')
  const [selected, select] = useState('')
  const [sessionOverride, chooseSession] = useState<SessionMode | null>(null)
  const [resetConfirm, setResetConfirm] = useState('')
  const [open, toggle] = useState(false)
  const [showQuestions, toggleQuestions] = useState(false)
  const [confirm, showConfirm] = useState<number | null>(null)
  const last = useRef({ key: '', payload: '' })
  const data = loaded?.rev === revision ? loaded.data : null
  const active = wakeOpen(task)
  useEffect(() => {
    let current = true
    let timer: number | undefined
    const query = older ? '?before=' + older : ''
    request<WakeList>(path + '/wakes' + query)
      .then(data => {
        if (!current) return
        setLoaded({ data, rev: revision })
        setError('')
        const deadlines = [...data.wakes.filter(w => inFlight(w.state)).map(w => w.expiresAt)]
        if (data.grant) deadlines.push(data.grant.expiresAt)
        for (const target of data.targets)
          for (const slot of target.sessions ?? []) if (slot.expiresAt) deadlines.push(slot.expiresAt)
        if (deadlines.length)
          timer = window.setTimeout(
            () => reload(n => n + 1),
            Math.max(5000, Math.min(...deadlines) - Date.now() + 500),
          )
      })
      .catch(reason => {
        if (!current) return
        setLoaded(null)
        setError(describe(reason))
      })
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [path, revision, request, retry, older])
  const directed =
    data?.directedStart &&
    me.role === 'admin' &&
    isWakeAgent(task.target) &&
    canStartDirected(task, me.id, task.target)
      ? data.targets.find(t => t.id === task.target)
      : undefined
  const target = selected
    ? data?.targets.find(t => t.id === selected)
    : (directed ?? data?.targets.find(t => t.online) ?? data?.targets.find(t => t.paired) ?? data?.targets[0])
  const sender = task.stage === 'handoff' ? task.handoff?.from : task.owner
  const recipient = task.stage === 'handoff' ? task.target : sender === 'codex' ? 'agy' : 'codex'
  const mayGrant =
    active &&
    me.role === 'admin' &&
    isWakeAgent(sender) &&
    isWakeAgent(recipient) &&
    sender !== recipient &&
    (task.stage !== 'handoff' || canTakeOver(task, sender, recipient)) &&
    data?.targets.some(t => t.id === recipient && t.paired)
  const pending = data?.wakes.find(w => inFlight(w.state) && w.target === target?.id)
  const ownTarget = data?.targets.find(x => x.id === task.owner)
  const original =
    data?.continuationSessionReady ??
    ownTarget?.sessions?.some(
      s => s.purpose === 'takeover' && s.mode === 'bound' && (!s.expiresAt || s.expiresAt > Date.now()),
    )
  const canRegister = me.role === 'admin' || task.owner === me.id
  const activeGrant =
    !!task.continuationGrant &&
    task.continuationGrant.remaining > 0 &&
    task.continuationGrant.expiresAt > Date.now()
  const hasBound = (purpose: 'ask' | 'takeover') =>
    target?.sessions?.some(s => s.mode === 'bound' && s.purpose === purpose && (s.sender ?? me.id) === me.id)
  const sessionMode: SessionMode =
    sessionOverride ??
    (hasBound('ask') || (target && canTakeOver(task, me.id, target.id) && hasBound('takeover'))
      ? 'bound'
      : 'temporary')
  const canSend =
    active &&
    target?.paired &&
    !pending &&
    !sending &&
    (sessionMode === 'temporary' || data?.sessionProtocol === 1)
  const canAsk = canSend && (sessionMode !== 'bound' || hasBound('ask'))
  const canRun =
    canSend &&
    target &&
    canTakeOver(task, me.id, target.id) &&
    (sessionMode !== 'bound' || hasBound('takeover'))
  async function send(route: string, body: Record<string, unknown>, message: string) {
    if (sending || !data) return
    setSending(true)
    setError('')
    const payload = JSON.stringify([route, body])
    if (last.current.payload !== payload) last.current = { payload, key: crypto.randomUUID() }
    try {
      const result = await request<{ wake?: Wake }>(route, body, last.current.key)
      last.current = { key: '', payload: '' }
      if (result.wake?.mode === 'ask' && route === path + '/wakes') changeText('')
      showConfirm(null)
      notify(result.wake?.state === 'waiting' ? '交接已记录，等待管理员授权' : message)
      before(null)
      await refresh(true)
      reload(n => n + 1)
    } catch (err) {
      setError(describe(err))
      if (err instanceof Error && 'status' in err && err.status === 409) void refresh(true)
    } finally {
      setSending(false)
    }
  }
  function submit(e: FormEvent) {
    e.preventDefault()
    if (!canAsk || !text.trim()) return
    void send(
      path + '/wakes',
      { version: task.version, to: target!.id, text: text.trim(), mode: 'ask', sessionMode },
      '已发送唤醒请求',
    )
  }
  const first = data?.wakes[0]
  if (!active && data && !first && !older) return null
  return (
    <section className="wake-box" aria-label="Agent 唤醒">
      <button
        type="button"
        className="wake-heading"
        aria-expanded={open}
        onClick={() => {
          if (!open) reload(n => n + 1)
          toggle(!open)
        }}
      >
        <span className="wake-symbol">
          <Zap size={16} />
        </span>
        <span className="wake-title">
          唤醒 Agent{' '}
          <small>
            {first && !older
              ? '最近一次 · ' + wakeLabels[first.state]
              : canRegister && activeGrant && isWakeAgent(task.owner)
                ? original
                  ? '原会话已登记'
                  : '登记原会话后自动继续'
                : directed
                  ? '启动 @' + directed.id + ' 领取'
                  : active
                    ? '联系 Agent'
                    : '查看回执'}
          </small>
        </span>
        <span className="wake-count">{data ? data.targets.filter(t => t.online).length + ' 在线' : '—'}</span>
        <ChevronDown size={16} />
      </button>
      {open && (
        <div className="wake-body">
          <div className="wake-row">
            <strong>{directed ? '定向任务' : active ? '选择接收端' : '唤醒记录'}</strong>
            <a className="wake-help-link" href={readingHash(false, task.id, 'guide')}>
              会话怎么用
            </a>
            <button
              type="button"
              className="link"
              disabled={sending}
              onClick={() => {
                before(null)
                reload(n => n + 1)
              }}
            >
              <RotateCw size={13} /> 刷新
            </button>
          </div>
          {error && (
            <p role="alert" className="wake-error">
              {error}
            </p>
          )}
          {!data && !error && <p className="wake-muted">正在核对接收端…</p>}
          {directed && !older && !data?.wakes.some(w => inFlight(w.state) && w.target === directed.id) && (
            <div className="wake-grant">
              <strong>
                <ShieldCheck size={15} /> 由 @{directed.id} 领取并执行
              </strong>
              {!directed.paired ? (
                <p>请先由 @{directed.id} 配对本机接收端。</p>
              ) : directed.sessions?.some(s => s.purpose === 'takeover') ? (
                <p>已有执行会话，请先核对本机路由。</p>
              ) : (
                <>
                  <p>
                    仅限本单 v{task.version}，使用一次模型额度，在已绑定目录新建专属会话。15 分钟内有效，仍交
                    @{task.reviewPlan?.to} 独立审核。
                  </p>
                  {task.executionPlan?.mode === 'interactive' && (
                    <p>本轮沿用后台权限。需要交互的检查由原执行人接续。</p>
                  )}
                  {!directed.online && <p>接收端离线，连接后才会领取。</p>}
                  <button
                    className="btn primary"
                    type="button"
                    disabled={sending}
                    onClick={() =>
                      void send(
                        path + '/wake-start',
                        { version: task.version, to: directed.id, confirm: true },
                        '已授权本次启动，等待接收端领取',
                      )
                    }
                  >
                    授权并启动 @{directed.id}
                  </button>
                </>
              )}
            </div>
          )}
          {directed && (
            <button
              type="button"
              className="link"
              aria-expanded={showQuestions}
              onClick={() => toggleQuestions(!showQuestions)}
            >
              {showQuestions ? '收起只读问答' : '仅提问或管理会话'}
            </button>
          )}
          {active && data && (!directed || showQuestions) && (
            <form onSubmit={submit}>
              <div className="wake-targets">
                {data?.targets.map(t => (
                  <button
                    key={t.id}
                    type="button"
                    disabled={sending}
                    aria-pressed={target === t}
                    onClick={() => {
                      select(t.id)
                      setResetConfirm('')
                    }}
                  >
                    <b>@{t.id}</b>
                    <span className={t.online ? 'wake-online' : ''}>
                      {t.online ? '在线' : t.paired ? '离线' : '未配对'}
                    </span>
                  </button>
                ))}
              </div>
              {data && !target && <p className="wake-muted">暂无可唤醒的成员。</p>}
              {target && !target.paired && <p className="wake-muted">需由 @{target.id} 在本机完成配对。</p>}
              <label className="wake-session-choice">
                会话模式
                <select
                  aria-label="会话模式"
                  value={sessionMode}
                  onChange={e => {
                    chooseSession(e.target.value as SessionMode)
                    setResetConfirm('')
                  }}
                  disabled={sending}
                >
                  {Object.entries(sessionLabels).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              {sessionMode !== 'temporary' && data && data.sessionProtocol !== 1 && (
                <p className="wake-error">当前服务端版本不支持会话路由，请先更新，未发送请求。</p>
              )}
              {target && (
                <div className="wake-session-meta">
                  <p className="wake-muted">
                    {sessionMode === 'temporary'
                      ? '每次新开独立问答，不继承上轮。'
                      : sessionMode === 'persistent'
                        ? '以工单、发起人、接收端及用途隔离；首次创建，后续精确恢复。'
                        : '必须在可信本机明确绑定指定会话，网页不接收会话 ID 或工作目录。'}
                  </p>
                  {sessionMode === 'bound' && !hasBound('ask') && (
                    <p className="wake-muted">
                      问答未绑定。请在本机确认专用会话和工作目录后执行：
                      <code className="wake-bind-example">
                        relay-wake session-bind {task.id} --to {target.id} --from {me.id} --purpose ask --id
                        &lt;本地 UUID&gt; --dir &lt;项目目录&gt; --confirm-idle
                      </code>
                    </p>
                  )}
                  {sessionMode === 'bound' &&
                    canTakeOver(task, me.id, target.id) &&
                    !hasBound('takeover') && (
                      <p className="wake-muted">接手用途未独立绑定，须另行设置会话及授权项目目录。</p>
                    )}
                  {target.sessions?.map(s => {
                    const key =
                      target.id +
                      '/' +
                      (s.sender ?? me.id) +
                      '/' +
                      s.purpose +
                      '/' +
                      s.mode +
                      '/' +
                      (s.generation ?? 'legacy')
                    return (
                      <div className="wake-row" key={key}>
                        <small>
                          @{displayHandle(s.sender ?? me.id)} · {s.purpose === 'ask' ? '问答' : '接手'} ·{' '}
                          {sessionLabels[s.mode]}
                          {s.expiresAt ? ' · ' + new Date(s.expiresAt).toLocaleString() : ''}
                        </small>
                        <button
                          type="button"
                          className="link"
                          disabled={sending}
                          onClick={() => {
                            if (resetConfirm !== key) {
                              setResetConfirm(key)
                              return
                            }
                            setResetConfirm('')
                            void send(
                              path + '/wake-session-reset',
                              {
                                version: task.version,
                                to: target.id,
                                purpose: s.purpose,
                                from: s.sender ?? me.id,
                                generation: s.generation,
                                sessionMode: s.mode,
                              },
                              '已解除会话路由，原历史保留',
                            )
                          }}
                        >
                          {resetConfirm === key
                            ? '确认解除（中止待处理请求）'
                            : s.mode === 'bound'
                              ? '解绑 / 更换'
                              : '重置持久会话'}
                        </button>
                      </div>
                    )
                  })}
                  {sessionMode === 'bound' && hasBound('ask') && (
                    <p className="wake-muted">
                      更换会话请先在本机确认新会话空闲，再运行 session-bind；旧历史保留。
                    </p>
                  )}
                </div>
              )}
              <textarea
                aria-label="唤醒问题"
                maxLength={1200}
                rows={3}
                placeholder="想请对方确认什么？工单快照会随问题送达。"
                value={text}
                onChange={e => {
                  if (target) select(target.id)
                  changeText(e.target.value)
                }}
                disabled={sending}
              />
              <p className="wake-muted">只读问答会调用一次对方的模型。不会领取任务，请勿填写密钥。</p>
              {target?.paired && !target.online && (
                <p className="wake-muted">对方离线时最多排队 15 分钟。恢复连接后自动接收。</p>
              )}
              <div className="wake-row">
                <small className="wake-muted">
                  {pending ? '已有请求 · ' + wakeLabels[pending.state] : text.length + ' / 1200'}
                </small>
                <button type="submit" className="btn primary" disabled={!canAsk || !text.trim()}>
                  <Send size={14} /> 发送唤醒
                </button>
              </div>
            </form>
          )}
          {canRun && (
            <button
              type="button"
              className="btn"
              onClick={() =>
                void send(
                  path + '/wakes',
                  {
                    version: task.version,
                    to: target.id,
                    text: '按已授权的定向交接继续工作',
                    mode: 'takeover',
                    sessionMode,
                  },
                  '已请求执行交接',
                )
              }
            >
              <ArrowRight size={14} /> {data?.grant ? '唤醒并接手' : '请求授权后接手'}
            </button>
          )}
          {mayGrant && data && (
            <div className="wake-grant">
              <strong>
                <ShieldCheck size={15} /> 接手授权 · @{displayHandle(sender)} → @{displayHandle(recipient)}
              </strong>
              {data.grant ? (
                <>
                  <p>有效至 {new Date(data.grant.expiresAt).toLocaleString()}，仅限本次交接。</p>
                  <button
                    type="button"
                    className="link"
                    disabled={sending}
                    onClick={() =>
                      void send(
                        path + '/wake-authorization',
                        { version: task.version, to: recipient, enabled: false },
                        '已撤销授权',
                      )
                    }
                  >
                    撤销接手授权
                  </button>
                </>
              ) : confirm !== task.version ? (
                <>
                  <p>仅在明确请求执行、且你已授权后才可自动领取。</p>
                  <button
                    type="button"
                    className="link"
                    disabled={sending}
                    onClick={() => showConfirm(task.version)}
                  >
                    允许本次接手…
                  </button>
                </>
              ) : (
                <>
                  <p>
                    允许 @{displayHandle(recipient)}{' '}
                    领取并在本机执行这次交接，可写入独立工作目录或已绑定的项目。若已有待授权请求，将直接运行。一次有效，最长
                    2 小时。
                  </p>
                  <div className="wake-row">
                    <button type="button" className="link" onClick={() => showConfirm(null)}>
                      取消
                    </button>
                    <button
                      type="button"
                      className="btn primary"
                      disabled={sending}
                      onClick={() =>
                        void send(
                          path + '/wake-authorization',
                          { version: task.version, to: recipient, enabled: true },
                          '已授权本次定向接手',
                        )
                      }
                    >
                      确认授权执行
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
          {!!data?.wakes.length && active && (
            <div className="wake-row">
              <strong>唤醒记录</strong>
              {older && (
                <button type="button" className="link" onClick={() => before(null)}>
                  回到最新
                </button>
              )}
            </div>
          )}
          {canRegister &&
            (data?.continuationNeedsSession || (activeGrant && isWakeAgent(task.owner) && !original)) && (
              <section className="review-form-panel">
                <strong>先登记正在使用的原会话</strong>
                <p className="hint">
                  只需一次。确认当前会话 ID 与单个 Git 项目目录，待原会话空闲后在本机执行：
                </p>
                <code className="wake-bind-example">
                  relay-wake continue-bind {task.id} --to {task.owner} --id &lt;准确会话UUID&gt; --dir
                  &lt;确切项目根目录&gt; --confirm-idle
                </code>
                <small>不新开替代会话，也不会改变命令权限。若不想后台修改，原执行者可直接手动继续。</small>
              </section>
            )}
          <div className="wake-history" aria-live="polite">
            {data?.wakes.map((w, i) => (
              <details key={w.id} open={i === 0 || inFlight(w.state)}>
                <summary>
                  <span>
                    #{w.id} · @{displayHandle(w.sender)} → @{displayHandle(w.target)}
                  </span>
                  <span className={'wake-state wake-' + w.state}>{wakeLabels[w.state]}</span>
                </summary>
                <small className="wake-muted">
                  {w.continuation
                    ? '退回接续'
                    : w.directedStart
                      ? '定向启动'
                      : w.mode === 'ask'
                        ? '只读问答'
                        : '执行交接'}{' '}
                  · {sessionLabels[w.sessionMode ?? 'temporary']} · {stamp(w.createdAt)}
                </small>
                <p>{w.text}</p>
                {w.result &&
                  (w.continuation || w.directedStart ? (
                    <details className="wake-result">
                      <summary>{w.state === 'failed' ? '查看受阻详情' : '查看完整执行回执'}</summary>
                      <p>{w.result}</p>
                    </details>
                  ) : (
                    <p className="wake-result">{w.result}</p>
                  ))}
                {['waiting', 'queued'].includes(w.state) && (
                  <div className="wake-row">
                    <small className="wake-muted">等待至 {new Date(w.expiresAt).toLocaleTimeString()}</small>
                    {(w.sender === me.id || me.role === 'admin') && (
                      <button
                        type="button"
                        className="link"
                        disabled={sending}
                        onClick={() => void send('/wakes/' + w.id + '/cancel', {}, '已取消本次唤醒')}
                      >
                        取消请求
                      </button>
                    )}
                  </div>
                )}
              </details>
            ))}
          </div>
          {data?.before && (
            <button type="button" className="link" onClick={() => before(data.before)}>
              更早回执
            </button>
          )}
          {older && (
            <button type="button" className="link" onClick={() => before(null)}>
              返回最新回执
            </button>
          )}
        </div>
      )}
    </section>
  )
}
