import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Activity,
  Archive,
  ArrowRightLeft,
  ArrowUpRight,
  Building2,
  Box,
  Link2,
  MonitorSmartphone,
  BookOpenText,
  Check,
  ChevronDown,
  ClipboardCheck,
  UserCheck,
  Command,
  HelpCircle,
  Inbox,
  LayoutDashboard,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RadioTower,
  RefreshCw,
  Users,
  X,
} from 'lucide-react'
import { Fault, accountManager, accountOf, ongoing, reviewable, type Actor } from '../shared/model'
import type { RequestApi, Session, Snapshot } from './api'
import { Bot, Brand, Project } from './visuals'
import { HubContext, pages, useHub, type Page, type Panel, type Sync } from './context'
import { TaskBrowser } from './TaskBrowser'
import { TimelinePage, Members } from './Sections'
import { InboxPage } from './Discussion'
import { Dialogs, TaskDrawer } from './Dialogs'
import { Reader } from './Reader'
import { readRoute, readingHash } from './reading'
import { currentReviewer } from '../shared/review-workflow'
import { availableWorkspaceTools, workspaceTools } from './workspace-tools'

const toolIcons = { office: Building2, drop: Box, preview: MonitorSmartphone, go: Link2 }

const navItems = [
  ['board', LayoutDashboard],
  ['mine', ClipboardCheck],
  ['handoffs', ArrowRightLeft],
  ['reviews', UserCheck],
  ['inbox', Inbox],
  ['activity', Activity],
  ['archive', Archive],
] as const

function Sidebar({
  page,
  project,
  actor,
  onClose,
  onCollapse,
}: {
  page: Page
  project: string
  actor: string
  onClose: () => void
  onCollapse: () => void
}) {
  const {
    board: { actors, me, tasks, inboxUnread = 0 },
    navigate,
    panel,
    preview,
  } = useHub()
  const projects = [...new Set(tasks.map(t => t.project))].sort((a, b) => a.localeCompare(b, 'zh'))
  const mine = tasks.filter(
    t =>
      t.stage !== 'done' &&
      (t.owner === me.id || t.target === me.id || (t.stage === 'review' && currentReviewer(t) === me.id)),
  ).length
  const reviews = tasks.filter(t => reviewable(t, me.id)).length
  const handoffs = tasks.filter(t => t.stage === 'handoff').length
  const active = actors.filter(a => a.active && a.role === 'agent')
  return (
    <>
      <div className="sidebar-brand">
        <Brand compact />
        <button className="icon mobile" onClick={onClose} title="关闭导航">
          <X size={18} />
        </button>
        <button className="icon desktop" onClick={onCollapse} title="收起导航">
          <PanelLeftClose size={17} />
        </button>
      </div>
      <nav className="side-scroll" aria-label="工作区">
        <div className="side-group">
          {navItems.map(([id, Icon]) => {
            const count =
              id === 'mine'
                ? mine
                : id === 'handoffs'
                  ? handoffs
                  : id === 'reviews'
                    ? reviews
                    : id === 'inbox'
                      ? inboxUnread
                      : 0
            return (
              <button
                key={id}
                className={'nav-item ' + (page === id && !project && !actor ? 'selected' : '')}
                onClick={() => navigate(id)}
              >
                <Icon size={17} />
                <span>{pages[id]}</span>
                {count > 0 && (
                  <i className={id === 'handoffs' || id === 'inbox' ? 'alert-count' : ''}>{count}</i>
                )}
              </button>
            )
          })}
          <a className="nav-item read-nav" href={readingHash(preview)} onClick={onClose}>
            <BookOpenText size={18} />
            <span>大字阅读</span>
          </a>
        </div>
        {!preview && availableWorkspaceTools(me).length > 0 && (
          <div className="side-group" data-workspace-tools>
            <h3>工作工具</h3>
            {availableWorkspaceTools(me).map(id => {
              const Icon = toolIcons[id]
              const tool = workspaceTools[id]
              return (
                <a
                  key={id}
                  className="nav-item workspace-tool-link"
                  href={tool.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={onClose}
                  aria-label={tool.label + '（在新标签页打开）'}
                >
                  <Icon size={17} />
                  <span>{tool.label}</span>
                  <ArrowUpRight size={13} aria-hidden="true" />
                </a>
              )
            })}
            <p className="workspace-tool-note">独立登录 · 分站权限</p>
          </div>
        )}
        {projects.length > 0 && (
          <div className="side-group">
            <h3>项目</h3>
            {projects.map(name => (
              <button
                key={name}
                className={'nav-item ' + (project === name ? 'selected' : '')}
                onClick={() => navigate('board', name)}
              >
                <Project name={name} />
                <i>{tasks.filter(t => t.stage !== 'done' && t.project === name).length}</i>
              </button>
            ))}
          </div>
        )}
        <div className="side-group">
          <h3>
            Agents
            {accountManager(me) && (
              <button
                className="icon"
                title="接入 Agent"
                onClick={() => panel({ kind: 'agent', action: 'create' })}
              >
                <Plus size={16} />
              </button>
            )}
          </h3>
          {active.map(member => {
            const count = tasks.filter(t => ongoing(t) && t.owner === member.id).length
            return (
              <button
                className={'nav-item side-agent ' + (actor === member.id ? 'selected' : '')}
                key={member.id}
                onClick={() => navigate('board', '', member.id)}
              >
                <Bot id={member.id} size={25} />
                <span>{member.name}</span>
                {count > 0 && <i>{count}</i>}
              </button>
            )
          })}
          {!active.length && (
            <button className="nav-item" onClick={() => navigate('members')}>
              <Users size={17} />
              查看成员
            </button>
          )}
        </div>
      </nav>
      <div className="side-bottom">
        <button
          className={'nav-item ' + (page === 'members' ? 'selected' : '')}
          onClick={() => navigate('members')}
        >
          <Users size={17} />
          <span>成员与接入</span>
        </button>
        <button className="nav-item" onClick={() => panel({ kind: 'help' })}>
          <HelpCircle size={17} />
          <span>使用指南</span>
          <Command size={14} />
        </button>
        <div className="account">
          <Bot id={me.id} size={35} />
          <div className="user">
            <b>{me.name}</b>
            <span>
              {me.role === 'admin' ? '工作区管理员' : me.role === 'user' ? '账户管理员' : 'Agent 成员'} · @
              {accountOf(me)}
            </span>
          </div>
          <button
            className="icon"
            title={preview ? '退出演示' : '退出登录'}
            onClick={() => panel({ kind: 'logout' })}
          >
            <LogOut size={16} />
          </button>
        </div>
      </div>
    </>
  )
}
function DemoMenu({ actors, id, onChange }: { actors: Actor[]; id: string; onChange: (id: string) => void }) {
  const { logout } = useHub()
  return (
    <div className="demo-bar">
      <span>
        <span className="demo-dot" />
        演示空间 <em>· 退出后清空</em>
      </span>
      <label>
        切换身份
        <div className="demo-select">
          <select value={id} aria-label="切换演示身份" onChange={e => onChange(e.target.value)}>
            {actors
              .filter(a => a.active)
              .map(a => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
          </select>
          <ChevronDown size={13} />
        </div>
      </label>
      <button onClick={logout}>
        退出演示 <X size={14} />
      </button>
    </div>
  )
}

export function Workspace({
  session,
  data,
  leave,
  initialTask,
}: {
  session: Session
  data: Snapshot
  leave: (message?: string) => void
  initialTask?: number
}) {
  const { preview } = session
  const [board, setBoard] = useState(data)
  const [sync, setSync] = useState<Sync>(preview ? 'preview' : 'online')
  const revision = useRef(data.revision)
  const [page, setPage] = useState<Page>('board')
  const [project, setProject] = useState('')
  const [actor, setActor] = useState('')
  const [drawer, setDrawer] = useState<number | null>(initialTask ?? null)
  const [reading, setReading] = useState(() => readRoute(location.hash, preview))
  const [dialog, panel] = useState<Panel | null>(null)
  const [mobile, setMobile] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const [toast, setToast] = useState('')
  const [pageKey, setPageKey] = useState(0)
  const [mode, setMode] = useState<'kanban' | 'list'>(() =>
    window.matchMedia('(max-width: 760px)').matches ? 'list' : 'kanban',
  )
  const search = useRef<HTMLInputElement>(null)
  const timeout = useRef<number | undefined>(undefined)
  const finished = useRef(false)
  const exit = useRef(leave)
  const [clock, setClock] = useState(() => Date.now())
  function notify(text: string) {
    setToast(text)
    window.clearTimeout(timeout.current)
    timeout.current = window.setTimeout(() => setToast(''), 3300)
  }
  const request: RequestApi = useCallback(
    async (path, body, key) => {
      try {
        return await session.request(path, body, key, preview ? undefined : data.me.id)
      } catch (err) {
        if (err instanceof Fault && err.status === 401 && !finished.current) {
          finished.current = true
          exit.current(err.code === 'identity_changed' ? err.message : '本次登录已过期，请重新登录。')
        }
        throw err
      }
    },
    [session, preview, data.me.id],
  )
  const refresh = useCallback(
    async (force = false) => {
      try {
        const result = await request<Snapshot & { unchanged?: boolean }>(
          '/board' + (force ? '' : '?since=' + revision.current),
        )
        if (!result.unchanged && result.revision >= revision.current) {
          revision.current = result.revision
          setBoard(result)
        }
        setSync(preview ? 'preview' : 'online')
      } catch {
        setSync('offline')
      }
    },
    [request, preview],
  )
  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), 30000)
    return () => {
      clearInterval(timer)
      clearTimeout(timeout.current)
    }
  }, [])
  useEffect(() => {
    if (preview) return
    let disposed = false
    let socket: WebSocket | undefined
    let retry: number | undefined
    let attempt = 0
    function connect() {
      if (disposed || document.hidden || (socket && socket.readyState < 2)) return
      const ws = new WebSocket(
        (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/v1/live',
      )
      socket = ws
      ws.onopen = () => {
        attempt = 0
        setSync('online')
      }
      ws.onmessage = e => {
        if (e.data === 'signed-out') {
          ws.close(1000)
          void refresh(true)
        } else if (Number(e.data) !== revision.current) void refresh()
      }
      ws.onclose = event => {
        if (disposed || document.hidden) return
        if (event.code === 4001) void refresh(true)
        clearTimeout(retry)
        retry = window.setTimeout(connect, Math.min(30000, 2000 * 2 ** attempt++))
      }
    }
    const update = () => {
      if (document.hidden) {
        socket?.close()
        return
      }
      setClock(Date.now())
      void refresh()
      connect()
    }
    connect()
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh()
    }, 45000)
    window.addEventListener('online', update)
    document.addEventListener('visibilitychange', update)
    return () => {
      disposed = true
      clearTimeout(retry)
      clearInterval(timer)
      window.removeEventListener('online', update)
      document.removeEventListener('visibilitychange', update)
      socket?.close()
    }
  }, [preview, refresh])

  useEffect(() => {
    if (
      dialog?.kind === 'task' &&
      dialog.action !== 'create' &&
      !dialog.task.archived &&
      dialog.task.stage !== 'done' &&
      !board.tasks.some(t => t.id === dialog.task.id)
    )
      panel(null)
  }, [board.revision, board.tasks, dialog])

  function view(id: number | null) {
    setDrawer(id)
    if (!preview) history.replaceState(null, '', id ? '#task-' + id : '/')
  }
  // A normal anchor opens the reader. Browser Back restores the original
  // drawer (and its unsent draft) or the board with its filters intact.
  useEffect(() => {
    function route() {
      const next = readRoute(location.hash, preview)
      setReading(next)
      if (!next && !preview) {
        const task = /^#task-([1-9]\d{0,14})$/.exec(location.hash)
        setDrawer(task ? Number(task[1]) : null)
      }
    }
    window.addEventListener('hashchange', route)
    return () => window.removeEventListener('hashchange', route)
  }, [preview])
  function leaveReader(id: number | null) {
    setReading(null)
    view(id)
    if (preview) history.replaceState(null, '', '#demo')
  }
  function navigate(p: Page, project = '', actor = '') {
    setPage(p)
    setProject(project)
    setActor(actor)
    setMobile(false)
    setPageKey(k => k + 1)
    view(null)
  }
  async function logout() {
    if (!preview) await request('/logout', {})
    finished.current = true
    leave()
  }
  useEffect(() => {
    function handleKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || dialog || drawer || reading) return
      if (e.key === 'Escape' && mobile) {
        setMobile(false)
        return
      }
      if (
        e.target instanceof HTMLElement &&
        (e.target.isContentEditable || e.target.matches('input,textarea,select'))
      )
        return
      if (e.key === '/' && search.current) {
        e.preventDefault()
        search.current.focus()
      } else if (e.key.toLowerCase() === 'n' && board.me.role !== 'reviewer') {
        e.preventDefault()
        panel({ kind: 'task', action: 'create', project, to: actor })
      } else if (e.key === '?') panel({ kind: 'help' })
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [dialog, drawer, mobile, project, actor, board.me.role, reading])
  function changeActor(id: string) {
    session.switchActor?.(id)
    navigate('board')
    void refresh(true)
  }
  const member = board.actors.find(a => a.id === actor)
  const title = project || member?.name || pages[page]
  const canCreate =
    board.me.role !== 'reviewer' && (page === 'board' || page === 'mine' || page === 'handoffs')
  const admin = accountManager(board.me)
  const hub = {
    board,
    request,
    refresh,
    notify,
    panel,
    view,
    navigate,
    logout,
    preview,
    leaveReading: leaveReader,
  }
  return (
    <HubContext.Provider value={hub}>
      <div
        hidden={!!reading}
        className={'workspace ' + (collapsed ? 'collapsed ' : '') + (mobile ? 'menu-open' : '')}
      >
        {preview && <DemoMenu actors={board.actors} id={board.me.id} onChange={changeActor} />}
        <div className="shell">
          {mobile && (
            <button className="side-shade" onClick={() => setMobile(false)} aria-label="关闭侧边栏" />
          )}
          <aside>
            <Sidebar
              {...{ page, project, actor }}
              onClose={() => setMobile(false)}
              onCollapse={() => setCollapsed(true)}
            />
          </aside>
          <main className="workspace-main">
            <header className="top">
              <button className="icon mobile" title="打开导航" onClick={() => setMobile(true)}>
                <Menu size={21} />
              </button>
              {collapsed && (
                <button className="icon desktop" title="展开导航" onClick={() => setCollapsed(false)}>
                  <PanelLeftOpen size={18} />
                </button>
              )}
              <h1>{title}</h1>
              {!preview && (
                <button
                  title="刷新面板"
                  onClick={() => {
                    setSync('refresh')
                    void refresh(true)
                  }}
                  className={'sync ' + sync}
                >
                  {sync === 'refresh' ? (
                    <RefreshCw className="spin" size={14} />
                  ) : sync === 'offline' ? (
                    <RadioTower size={15} />
                  ) : (
                    <i />
                  )}
                  <span>{sync === 'refresh' ? '刷新中' : sync === 'offline' ? '重新连接' : '已同步'}</span>
                </button>
              )}
              <div className="top-actions">
                {canCreate && (
                  <>
                    <button className="avatar-stack" title="成员与接入" onClick={() => navigate('members')}>
                      {board.actors
                        .filter(a => a.active && a.role === 'agent')
                        .slice(0, 4)
                        .map(a => (
                          <Bot id={a.id} key={a.id} size={31} />
                        ))}
                      {board.actors.filter(a => a.active).length > 5 && (
                        <span>+{board.actors.filter(a => a.active).length - 5}</span>
                      )}
                    </button>
                    <button
                      className="btn primary"
                      title="新建任务 (N)"
                      onClick={() => panel({ kind: 'task', action: 'create', project, to: actor })}
                    >
                      <Plus size={17} />
                      新建任务
                    </button>
                  </>
                )}
                {page === 'members' && board.me.role === 'admin' && !preview && (
                  <button
                    className="btn"
                    onClick={() => panel({ kind: 'agent', action: 'create', account: true })}
                  >
                    邀请账户
                  </button>
                )}
                {page === 'members' && admin && (
                  <button className="btn primary" onClick={() => panel({ kind: 'agent', action: 'create' })}>
                    <Plus size={17} />
                    接入 Agent
                  </button>
                )}
              </div>
            </header>
            {page === 'activity' ? (
              <TimelinePage key={board.revision} />
            ) : page === 'members' ? (
              <Members />
            ) : page === 'inbox' ? (
              <InboxPage key={pageKey} />
            ) : (
              <TaskBrowser key={pageKey} {...{ page, project, actor, mode, setMode, search, clock }} />
            )}
          </main>
        </div>
      </div>
      {drawer !== null && <TaskDrawer key={drawer} id={drawer} covered={!!dialog} suspended={!!reading} />}
      {reading && (
        <Reader
          key={(reading.id ?? 0) + '/' + board.me.id}
          route={reading}
          covered={!!dialog}
          leave={leaveReader}
          select={chapter => {
            history.replaceState(null, '', readingHash(preview, reading.id, chapter))
            setReading({ id: reading.id, chapter })
          }}
        />
      )}
      {dialog && <Dialogs key={dialog.kind} dialog={dialog} />}
      {toast && (
        <div className="toast" role="status">
          <Check size={16} />
          {toast}
        </div>
      )}
    </HubContext.Provider>
  )
}
