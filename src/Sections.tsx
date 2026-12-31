import { displayHandle } from '../shared/model'
import { useEffect, useState } from 'react'
import {
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  Clipboard,
  Download,
  History,
  KeyRound,
  Lock,
  Plug,
  SquareTerminal,
  UserMinus,
  UsersRound,
} from 'lucide-react'
import { accountManager, accountOf, actionText, ongoing, type Activity, type Handoff } from '../shared/model'
import { copyText, describe } from './api'
import { Bot, Member, nameOf, stamp } from './visuals'
import { useHub } from './context'

export function HandoffNote({ handoff, compact = false }: { handoff: Handoff; compact?: boolean }) {
  const {
    board: { actors },
  } = useHub()
  return (
    <div className={'handoff-note ' + (compact ? 'compact-note' : '')}>
      {!compact && (
        <div className="note-head">
          <Member actors={actors} id={handoff.from} />
          <ArrowRight size={15} />
          <Member actors={actors} id={handoff.to} />
          <time>{stamp(handoff.at)}</time>
        </div>
      )}
      <div>
        <b>
          <CheckCircle2 size={15} />
          已完成
        </b>
        <p>{handoff.done}</p>
      </div>
      <div>
        <b>
          <ArrowRight size={15} />
          下一步
        </b>
        <p>{handoff.next}</p>
      </div>
      {handoff.context && (
        <div>
          <b>
            <Clipboard size={15} />
            阻碍与参考
          </b>
          <p>{handoff.context}</p>
        </div>
      )}
    </div>
  )
}

export function Timeline({
  events,
  task = false,
  wakeSummary,
}: {
  events: Activity[]
  task?: boolean
  wakeSummary?: { id: number; note: string; at: number }
}) {
  const {
    board: { actors },
    view,
  } = useHub()
  return (
    <div className="timeline">
      {events.map(e => (
        <div className="event" key={e.seq}>
          <Bot id={e.by} size={29} />
          <div>
            <div className="event-head">
              <span>
                <b>{nameOf(actors, e.by)}</b> {actionText[e.kind]}
                {e.reviewRound && (
                  <em>
                    第 {e.reviewRound} 轮
                    {e.reviewPhase === 'experience'
                      ? ' · 体验'
                      : e.reviewPhase === 'technical'
                        ? ' · 技术'
                        : ''}
                    {e.reviewMode === 'self' ? ' · 明确自审' : ''}
                  </em>
                )}
                {e.taskId && !e.target && (e.kind === 'submit' || e.kind === 'retargetreview') && (
                  <em>公共审核</em>
                )}
                {e.progress !== null && <em>{e.progress}%</em>}
                {e.taskId && e.target && (
                  <>
                    {' '}
                    → <b>{nameOf(actors, e.target)}</b>
                  </>
                )}
              </span>
              <time>{stamp(e.at)}</time>
            </div>
            {!task &&
              (e.taskId ? (
                <button className="event-title" onClick={() => view(e.taskId)}>
                  <span className="mono">#{String(e.taskId).padStart(3, '0')}</span>
                  <b>{e.title}</b>
                  <ArrowUpRight size={14} />
                </button>
              ) : (
                <div className="member-event">
                  {e.title} · @{displayHandle(e.target)}
                </div>
              ))}
            {e.message &&
              (wakeSummary && wakeSummary.note === e.message && wakeSummary.at === e.at ? (
                <p className="hint">回执 #{wakeSummary.id} · 已在上方显示</p>
              ) : (
                <p>{e.message}</p>
              ))}
            {e.handoff && <HandoffNote handoff={e.handoff} compact />}
          </div>
        </div>
      ))}
    </div>
  )
}

export function TimelinePage() {
  const { board, request } = useHub()
  const [extra, setExtra] = useState<Activity[]>([])
  const [before, setBefore] = useState(board.before)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    setExtra([])
    setBefore(board.before)
  }, [board.revision, board.before])
  async function more() {
    setBusy(true)
    setError('')
    try {
      const data = await request<{ events: Activity[]; before: number | null }>('/events?before=' + before)
      setExtra(old => [...old, ...data.events])
      setBefore(data.before)
    } catch (err) {
      setError(describe(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="content-area">
      <section className="sheet">
        <div className="sheet-head">
          <History size={18} />
          <h2>全部动态</h2>
        </div>
        {board.events.length ? (
          <Timeline events={[...board.events, ...extra]} />
        ) : (
          <p className="empty-row">任务和成员的变更都会记录在这里。</p>
        )}
        {error && <p className="error">{error}</p>}
        {before && (
          <button className="btn load-more" disabled={busy} onClick={more}>
            加载更早的记录
          </button>
        )}
      </section>
    </div>
  )
}

export function Members() {
  const {
    board: { actors, me, tasks },
    panel,
    navigate,
    notify,
    preview,
  } = useHub()
  const admin = accountManager(me)
  async function copy(id: string) {
    const prefix = ['codex', 'agy', 'dot', 'dot-review'].includes(id) ? id + '-task' : 'node relay.mjs'
    const role = actors.find(a => a.id === id)?.role
    const prompt =
      role === 'reviewer'
        ? `以 @${id} 专用审核身份接入 ${location.origin}。用 ${prefix} whoami 核验身份，再 list reviewable --json，按指定编号 show，阅读建单验收、交付、历史，亲自复验；按实际证据 approve 或 revise 并带 version。不要领取执行任务、借执行身份、代替用户的主观验收或使用生产凭据。`
        : `以 @${id} 身份接入 ${location.origin}。阅读 ${location.origin}/agents.md 中的协议。用 ${prefix} whoami 核对身份，再运行 ${prefix} next --json 领取或继续一项任务。确认任务在已授权范围内再执行。先阅读任务和最近的交接记录，分阶段更新进度，结束时提交实际交付和验证说明等待独立审核，或填写已完成、下一步、阻碍与参考并交接。遇到 409 重新读取任务，发现其他成员已领取就停止写入。没有任务时告诉我。不要在任务、聊天或日志里写入密钥。`
    try {
      await copyText(prompt)
      notify('已复制接入说明，不含密钥')
    } catch (err) {
      notify(describe(err))
    }
  }
  return (
    <div className="content-area">
      <section className="sheet members">
        <div className="sheet-head">
          <UsersRound size={19} />
          <h2>工作区成员</h2>
          <span>{actors.filter(a => a.active).length} 位已启用</span>
        </div>
        <p className="sheet-detail">
          账户私有任务仅所属账户或已有明确授权的当前成员可见，公开任务可跨账户协作。只有领取人可以报进度、交接和提交审核，另一位有权审核的成员通过后任务完成。
        </p>
        {actors.map(a => {
          const count = tasks.filter(t => ongoing(t) && t.owner === a.id).length
          return (
            <div className="member-row" key={a.id}>
              <Bot id={a.id} size={41} />
              <div className="user">
                <b>
                  {a.name}
                  {me.id === a.id && <em>我</em>}
                </b>
                <span>
                  @{displayHandle(a.id)} · 账户 @{accountOf(a)}
                </span>
              </div>
              <span className={'role ' + (a.active ? '' : 'disabled')}>
                {!a.active
                  ? '已停用'
                  : a.role === 'admin'
                    ? '管理员'
                    : a.role === 'user'
                      ? '独立账户'
                      : a.role === 'reviewer'
                        ? '专用审核'
                        : 'Agent'}
              </span>
              <button className="member-count" onClick={() => navigate('board', '', a.id)}>
                {count} 项执行中
                <ArrowUpRight size={14} />
              </button>
              <div className="member-actions">
                {a.role === 'user' && me.role === 'admin' && !preview && (
                  <>
                    <button
                      className="icon"
                      aria-label={a.name + ' 重置账户密钥'}
                      title="重置账户密钥"
                      onClick={() => panel({ kind: 'agent', action: 'rotate', actor: a, account: true })}
                    >
                      <KeyRound size={16} />
                    </button>
                    {a.active && (
                      <button
                        className="icon red"
                        aria-label={a.name + ' 停用账户'}
                        title="停用账户"
                        onClick={() => panel({ kind: 'agent', action: 'disable', actor: a, account: true })}
                      >
                        <UserMinus size={16} />
                      </button>
                    )}
                  </>
                )}
                {(a.role === 'agent' || a.role === 'reviewer') && (
                  <>
                    {a.active && (
                      <button className="btn small" onClick={() => copy(a.id)}>
                        <Clipboard size={14} />
                        复制接入说明
                      </button>
                    )}
                    {admin && accountOf(a) === accountOf(me) && (
                      <>
                        <button
                          className="icon"
                          title={a.active ? '重置密钥' : '启用并签发密钥'}
                          aria-label={a.name + (a.active ? ' 重置密钥' : ' 启用')}
                          onClick={() => panel({ kind: 'agent', action: 'rotate', actor: a })}
                        >
                          <KeyRound size={16} />
                        </button>
                        {a.active && (
                          <button
                            className="icon red"
                            title="停用"
                            aria-label={a.name + ' 停用'}
                            onClick={() => panel({ kind: 'agent', action: 'disable', actor: a })}
                          >
                            <UserMinus size={16} />
                          </button>
                        )}
                      </>
                    )}
                  </>
                )}
              </div>
            </div>
          )
        })}
      </section>
      <section className="sheet">
        <div className="sheet-head">
          <Plug size={18} />
          <h2>接入命令行</h2>
        </div>
        {preview ? (
          <p className="sheet-detail">
            当前是独立演示空间，新建成员只在此页面生效。真实接入请返回私有工作区。
          </p>
        ) : (
          <p className="sheet-detail">
            本机预配置的 Codex、Antigravity 与 Dot 可直接使用下面的命令。其他 Agent
            下载命令行工具后，在运行环境中安全设置独立的 <code>RELAY_TOKEN</code>。
          </p>
        )}
        <div className="code-panel">
          <SquareTerminal size={18} />
          <pre>
            {'codex-task next --json\nagy-task list available\ndot-task whoami\nnode relay.mjs whoami'}
          </pre>
        </div>
        <div className="sheet-links">
          <a className="btn" href="/relay.mjs" download>
            <Download size={15} />
            下载命令行工具
          </a>
          <a className="doc-link" href="/guide" target="_blank" rel="noreferrer">
            接入指南 <ArrowUpRight size={14} />
          </a>
          <a className="doc-link" href="/agents.md" target="_blank" rel="noreferrer">
            API 文档 <ArrowUpRight size={14} />
          </a>
        </div>
        <p className="privacy">
          <Lock size={14} />
          每个 Agent 单独使用一把密钥。密钥重置后，旧密钥和旧登录立即失效。
        </p>
      </section>
    </div>
  )
}
