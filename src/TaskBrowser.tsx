import { useEffect, useRef, useState, type RefObject } from 'react'
import {
  AlertCircle,
  Archive,
  ArrowRight,
  ArrowRightLeft,
  Check,
  ChevronRight,
  ClipboardList,
  Columns3,
  Filter,
  Inbox,
  List,
  Plus,
  RotateCcw,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react'
import {
  accountManager,
  available,
  priorities,
  queueOrder,
  reviewable,
  taskVisibility,
  visibilityNames,
  type Task,
} from '../shared/model'
import { describe, readTasks } from './api'
import { useHub, type Page } from './context'
import { currentReviewPhase, currentReviewer } from '../shared/review-workflow'
import {
  nextAction,
  boardLane,
  boardLanes,
  laneLabels,
  revisionRound,
  workStatus,
  workStatusLabels,
} from '../shared/work-status'
import {
  ago,
  Bot,
  ColumnIcon,
  Member,
  nameOf,
  PriorityIcon,
  Progress,
  Project,
  stamp,
  Status,
} from './visuals'

const groups = boardLanes
const sortRecent = (a: Task, b: Task) => b.updatedAt - a.updatedAt || b.id - a.id
function compare(a: Task, b: Task) {
  if (a.stage !== b.stage)
    return (
      ['handoff', 'ready', 'active', 'blocked', 'review', 'done'].indexOf(a.stage) -
      ['handoff', 'ready', 'active', 'blocked', 'review', 'done'].indexOf(b.stage)
    )
  if (a.stage === 'ready' || a.stage === 'handoff') return queueOrder(a, b)
  return sortRecent(a, b)
}
function Claim({ task, compact = false }: { task: Task; compact?: boolean }) {
  const {
    board: { me },
    panel,
  } = useHub()
  if (!available(task, me.id)) return null
  const label = task.stage === 'handoff' ? '接手' : '领取'
  return (
    <button
      className={'btn small ' + (task.stage === 'handoff' ? 'subtle' : '')}
      title={label + ' #' + task.id}
      onClick={e => {
        e.stopPropagation()
        panel({ kind: 'task', action: 'claim', task })
      }}
    >
      {label}
      {!compact && <ArrowRight size={13} />}
    </button>
  )
}
function Card({ task: t, now }: { task: Task; now: number }) {
  const {
    board: { actors, me, nextActions },
    view,
  } = useHub()
  const hand = t.stage === 'handoff' ? t.handoff : null
  const active = t.stage === 'active' || t.stage === 'blocked'
  const showOwner = t.owner || t.target
  const closed = t.stage === 'done'
  const next = available(t, me.id)
  const revision = revisionRound(t)
  const revising = boardLane(t) === 'revision'
  return (
    <article className={'task-card stage-' + t.stage} data-work-status={workStatus(t)}>
      <button
        className="card-hit"
        aria-label={'查看任务 #' + t.id + ' ' + t.title}
        onClick={() => view(t.id)}
      />
      <div className="card-meta">
        <Project name={t.project} />
        <span className="mono">#{String(t.id).padStart(3, '0')}</span>
        <PriorityIcon level={t.priority} />
        <span className="visibility-label">{visibilityNames[taskVisibility(t)]}</span>
      </div>
      <h3>{t.title}</h3>
      {revising ? (
        <div className="revision-snippet">
          <Status task={t} />
          <b>
            {revision
              ? `第 ${revision.round} 轮${revision.phase === 'experience' ? '体验' : '技术'}退回`
              : '旧单迁移后重新送审'}
          </b>
          <p>
            {workStatus(t) === 'revision_blocked'
              ? t.blocker || t.note
              : workStatus(t) === 'revising'
                ? t.note
                : revision?.feedback || '原执行者需正式重新提交当前候选。'}
          </p>
        </div>
      ) : hand ? (
        <div className="next-snippet">
          <b>
            <ArrowRight size={13} />
            下一步
          </b>
          <p>{hand.next}</p>
        </div>
      ) : t.stage === 'review' && t.review ? (
        <div className="review-snippet">
          <b>
            {currentReviewPhase(t) === 'experience'
              ? '待体验 · ' + nameOf(actors, currentReviewer(t))
              : currentReviewer(t)
                ? '指定审核 · ' + nameOf(actors, currentReviewer(t))
                : '公共审核'}{' '}
            · 第 {t.review.round} 轮
          </b>
          <p>
            {currentReviewPhase(t) === 'experience' ? '技术已通过，等待用户实际体验。' : t.review.summary}
          </p>
        </div>
      ) : t.stage === 'blocked' ? (
        <div className="block-snippet">
          <AlertCircle size={14} />
          <p>{t.blocker || t.note}</p>
        </div>
      ) : (
        (t.brief || t.note) && <p className="card-brief">{closed ? t.note : t.goal || t.brief || t.note}</p>
      )}
      <p className="card-next-action" data-next-action>
        下一步：{nextActions?.[t.id] ?? nextAction(t)}
      </p>
      {active && <Progress value={t.progress} />}
      <div className="card-base">
        {hand ? (
          <div className="handoff-row">
            <Member actors={actors} id={hand.from} />
            <ArrowRight size={13} />
            {t.target ? <Member actors={actors} id={t.target} /> : !next ? <span>队列</span> : null}
          </div>
        ) : showOwner ? (
          <Member actors={actors} id={showOwner} />
        ) : (
          <time title={stamp(t.updatedAt)}>{ago(t.updatedAt, now)}</time>
        )}
        {next ? <Claim task={t} /> : <time title={stamp(t.updatedAt)}>{ago(t.updatedAt, now)}</time>}
      </div>
    </article>
  )
}
function Row({ task: t, now }: { task: Task; now: number }) {
  const {
    board: { actors, nextActions },
    view,
  } = useHub()
  return (
    <article className="task-row">
      <button
        className="card-hit"
        aria-label={'查看任务 #' + t.id + ' ' + t.title}
        onClick={() => view(t.id)}
      />
      <div className="row-task">
        <PriorityIcon level={t.priority} />
        <div>
          <h3>{t.title}</h3>
          <small className="row-next-action" data-next-action>
            {nextActions?.[t.id] ?? nextAction(t)}
          </small>
          <span>
            <span className="mono">#{String(t.id).padStart(3, '0')}</span>
            <Project name={t.project} />
            <span className="visibility-label">{visibilityNames[taskVisibility(t)]}</span>
          </span>
        </div>
      </div>
      <Status task={t} />
      <div className="row-person">
        {t.stage === 'handoff' && t.handoff && (
          <>
            <Bot id={t.handoff.from} size={22} />
            <ArrowRight size={13} />
          </>
        )}
        {t.stage === 'review' && t.review ? (
          currentReviewer(t) ? (
            <Member actors={actors} id={currentReviewer(t)} />
          ) : (
            <span>公共审核</span>
          )
        ) : (
          <Member actors={actors} id={t.owner || t.target} />
        )}
      </div>
      <div className="row-progress">
        {t.progress > 0 || t.stage !== 'ready' ? <Progress value={t.progress} /> : '—'}
      </div>
      <time title={stamp(t.updatedAt)}>{ago(t.updatedAt, now)}</time>
      <div className="row-claim">
        {!t.archived && <Claim task={t} compact />}
        <ChevronRight size={14} />
      </div>
    </article>
  )
}
function Empty({
  empty,
  filtered,
  page,
  clear,
}: {
  empty: boolean
  filtered: boolean
  page: Page
  clear: () => void
}) {
  const {
    panel,
    navigate,
    board: { me },
  } = useHub()
  const first = me.role !== 'reviewer' && empty && !filtered && page === 'board'
  const Icon =
    page === 'archive' ? Archive : page === 'handoffs' ? ArrowRightLeft : page === 'mine' ? Inbox : Search
  const title = first
    ? '创建第一项任务'
    : filtered
      ? '没有符合条件的任务'
      : page === 'mine'
        ? '你还没有任务'
        : page === 'archive'
          ? '暂无归档任务'
          : page === 'handoffs'
            ? '暂时没有待交接的任务'
            : page === 'reviews'
              ? '现在没有等你审核的任务'
              : '这里还没有任务'
  return (
    <div className="empty">
      {first ? (
        <div className="first-icon">
          <Bot id="codex" hero size={76} />
          <span>
            <ClipboardList size={35} />
          </span>
          <Bot id="agy" hero size={76} />
        </div>
      ) : (
        <div className="empty-icon">
          <Icon size={26} />
        </div>
      )}
      <h2>{title}</h2>
      <p>
        {first
          ? '写下目标，放进公共队列，或指定一位 Agent 来领取。'
          : filtered
            ? '试试其他关键词，或清除当前筛选。'
            : page === 'mine'
              ? '从看板领取任务后，就能在这里跟进。'
              : page === 'archive'
                ? '归档会保留任务详情和所有交接记录。'
                : page === 'handoffs'
                  ? '有成员发起交接时，任务和下一步会出现在这里。'
                  : page === 'reviews'
                    ? '指定给你的审核，以及你能参与的公共审核，都会出现在这里。'
                    : '在这里创建任务并跟进执行进度。'}
      </p>
      {filtered ? (
        <button className="btn" onClick={clear}>
          <RotateCcw size={15} />
          清除筛选
        </button>
      ) : first ? (
        <div className="row">
          <button className="btn primary" onClick={() => panel({ kind: 'task', action: 'create' })}>
            <Plus size={16} />
            新建任务
          </button>
          {accountManager(me) && (
            <button className="btn" onClick={() => navigate('members')}>
              接入 Agent
            </button>
          )}
        </div>
      ) : (
        <button className="btn" onClick={() => navigate('board')}>
          前往任务看板 <ArrowRight size={15} />
        </button>
      )}
    </div>
  )
}

interface BrowserProps {
  page: Page
  project: string
  actor: string
  mode: 'kanban' | 'list'
  setMode: (v: 'kanban' | 'list') => void
  search: RefObject<HTMLInputElement | null>
  clock: number
}
const blank = { stage: '', person: '', priority: '', proj: '', visibility: '', available: false }
export function TaskBrowser({ page, project, actor, mode, setMode, search, clock }: BrowserProps) {
  const { board, request, panel, navigate } = useHub()
  const { me, actors } = board
  const [query, setQuery] = useState('')
  const [filters, setFilters] = useState(blank)
  const [open, setOpen] = useState(false)
  const [archive, setArchive] = useState<Task[] | null>(null)
  const [allDone, setAllDone] = useState<Task[] | null>(null)
  const [loadedRevision, setLoadedRevision] = useState(-1)
  const [error, setError] = useState('')
  const button = useRef<HTMLDivElement>(null)
  const isArchived = page === 'archive'
  const isHandoffs = page === 'handoffs'
  const isReviews = page === 'reviews'
  const list = mode === 'list' || isArchived || isHandoffs || isReviews
  const hasOlder = board.tasks.filter(t => t.stage === 'done').length >= 100
  useEffect(() => {
    let cancelled = false
    if (isArchived || hasOlder) {
      setError('')
      readTasks(request, isArchived ? 'archived=true' : 'scope=done')
        .then(rows => {
          if (!cancelled) {
            ;(isArchived ? setArchive : setAllDone)(rows)
            setLoadedRevision(board.revision)
          }
        })
        .catch(err => {
          if (!cancelled) setError(describe(err))
        })
    }
    return () => {
      cancelled = true
    }
  }, [board.revision, isArchived, hasOlder, request])
  useEffect(() => {
    if (!open) return
    function close(e: PointerEvent) {
      if (!button.current?.contains(e.target as Node)) setOpen(false)
    }
    function esc(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', esc)
    }
  }, [open])

  const currentArchive = loadedRevision === board.revision ? archive : null
  const currentDone = loadedRevision === board.revision ? allDone : null
  const projects = [...new Set((isArchived ? currentArchive || [] : board.tasks).map(t => t.project))]
  const count = Object.values(filters).filter(Boolean).length
  const needle = query.trim().toLowerCase()
  const matches = (t: Task, id: string) =>
    !id ||
    t.owner === id ||
    t.target === id ||
    (t.stage === 'review' && currentReviewer(t) === id) ||
    (t.stage === 'handoff' && t.handoff?.from === id)
  const pool = isArchived
    ? currentArchive || []
    : hasOlder && currentDone
      ? [...board.tasks.filter(t => t.stage !== 'done'), ...currentDone]
      : board.tasks
  const visible = pool
    .filter(t => {
      if (
        page === 'mine' &&
        t.owner !== me.id &&
        t.target !== me.id &&
        !(t.stage === 'review' && currentReviewer(t) === me.id)
      )
        return false
      if (isReviews && !reviewable(t, me.id)) return false
      if (isHandoffs && t.stage !== 'handoff') return false
      if (filters.available && !available(t, me.id)) return false
      if (filters.visibility && taskVisibility(t) !== filters.visibility) return false
      if (!matches(t, actor) || !matches(t, filters.person)) return false
      if ((project && t.project !== project) || (filters.proj && t.project !== filters.proj)) return false
      if (
        (filters.stage && workStatus(t) !== filters.stage) ||
        (filters.priority && t.priority !== filters.priority)
      )
        return false
      if (needle) {
        return [
          '#' + t.id,
          '#' + String(t.id).padStart(3, '0'),
          t.title,
          t.project,
          t.brief,
          t.fullPrompt,
          t.legacyBrief,
          t.note,
          t.review?.summary,
          t.review?.feedback,
          t.blocker,
          t.handoff?.next,
          t.handoff?.done,
          t.handoff?.context,
          nameOf(actors, t.owner || t.target),
        ]
          .join(' ')
          .toLowerCase()
          .includes(needle)
      }
      return true
    })
    .sort(isArchived ? sortRecent : compare)
  const filtered = !!needle || count > 0 || !!actor || !!project
  function reset() {
    setQuery('')
    setFilters(blank)
    if (actor || project) navigate(page)
  }
  const set = (key: keyof typeof filters, value: string | boolean) => setFilters({ ...filters, [key]: value })
  return (
    <>
      <div className="toolbar">
        {!isArchived && !isHandoffs && !isReviews ? (
          <div className="switcher" aria-label="视图">
            <button aria-pressed={!list} title="看板" onClick={() => setMode('kanban')}>
              <Columns3 size={15} />
              <span>看板</span>
            </button>
            <button aria-pressed={list} title="列表" onClick={() => setMode('list')}>
              <List size={16} />
              <span>列表</span>
            </button>
          </div>
        ) : (
          <span className="toolbar-caption">{visible.length} 项任务</span>
        )}
        {filtered && (
          <button className="link clear-filter" onClick={reset}>
            <X size={13} />
            清除筛选
          </button>
        )}
        <div className="search">
          <Search size={16} />
          <input
            type="search"
            placeholder="搜索任务"
            aria-label="搜索任务"
            ref={search}
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape') {
                setQuery('')
                e.currentTarget.blur()
              }
            }}
          />
          {query ? (
            <button title="清除搜索" className="icon" onClick={() => setQuery('')}>
              <X size={14} />
            </button>
          ) : (
            <kbd>/</kbd>
          )}
        </div>
        <div className="filter-wrap" ref={button}>
          <button
            className={'btn filter-btn ' + (count || open ? 'subtle' : '')}
            aria-expanded={open}
            aria-label="筛选任务"
            onClick={() => setOpen(!open)}
          >
            <SlidersHorizontal size={15} />
            <span>筛选</span>
            {!!count && <b>{count}</b>}
          </button>
          {open && (
            <div className="filter-pop pop">
              <div className="pop-head">
                <b>
                  <Filter size={14} />
                  筛选任务
                </b>
                <button className="link" onClick={() => setFilters(blank)}>
                  重置
                </button>
              </div>
              {!isHandoffs && !isReviews && (
                <label>
                  状态
                  <select
                    aria-label="按状态"
                    value={filters.stage}
                    onChange={e => set('stage', e.target.value)}
                  >
                    <option value="">全部状态</option>
                    {Object.entries(workStatusLabels).map(([id, name]) => (
                      <option value={id} key={id}>
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {!project && (
                <label>
                  项目
                  <select
                    aria-label="按项目"
                    value={filters.proj}
                    onChange={e => set('proj', e.target.value)}
                  >
                    <option value="">全部项目</option>
                    {projects.map(p => (
                      <option key={p}>{p}</option>
                    ))}
                  </select>
                </label>
              )}
              {!actor && (
                <label>
                  成员
                  <select
                    aria-label="按成员"
                    value={filters.person}
                    onChange={e => set('person', e.target.value)}
                  >
                    <option value="">全部成员</option>
                    {actors.map(a => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label>
                可见性
                <select
                  aria-label="按可见性"
                  value={filters.visibility}
                  onChange={e => set('visibility', e.target.value)}
                >
                  <option value="">全部可见性</option>
                  <option value="private">私有</option>
                  <option value="public">公开</option>
                </select>
              </label>
              <label>
                优先级
                <select
                  aria-label="按优先级"
                  value={filters.priority}
                  onChange={e => set('priority', e.target.value)}
                >
                  <option value="">全部优先级</option>
                  {Object.entries(priorities).map(([id, name]) => (
                    <option value={id} key={id}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              {!isArchived && !isReviews && (
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={filters.available}
                    onChange={e => set('available', e.target.checked)}
                  />
                  只看我可以领取的
                </label>
              )}
              <button className="btn dark" onClick={() => setOpen(false)}>
                <Check size={15} />
                显示 {visible.length} 个结果
              </button>
            </div>
          )}
        </div>
      </div>
      <div className={'canvas ' + (list ? 'list-canvas' : 'kanban-canvas')}>
        {error ? (
          <div className="error">{error}</div>
        ) : isArchived && !currentArchive ? (
          <div className="loading">正在读取归档…</div>
        ) : !visible.length ? (
          <Empty empty={!pool.length} filtered={filtered} page={page} clear={reset} />
        ) : list ? (
          <div className="list-box">
            <div className="list-labels">
              <span>任务</span>
              <span>状态</span>
              <span>成员</span>
              <span>进度</span>
              <span>最近更新</span>
              <span />
            </div>
            {visible.map(t => (
              <Row key={t.id} task={t} now={clock} />
            ))}
          </div>
        ) : (
          <div className="kanban">
            {groups.map(stage => {
              const rows = visible.filter(t => boardLane(t) === stage)
              return (
                <section key={stage} className="lane" data-lane={stage}>
                  <div className="lane-title">
                    <ColumnIcon stage={stage} />
                    <h2>{laneLabels[stage]}</h2>
                    <span>{rows.length}</span>
                    {stage === 'ready' && me.role !== 'reviewer' && (
                      <button
                        className="icon"
                        title="添加待领取任务"
                        onClick={() => panel({ kind: 'task', action: 'create', project, to: actor })}
                      >
                        <Plus size={17} />
                      </button>
                    )}
                  </div>
                  {rows.map(t => (
                    <Card task={t} now={clock} key={t.id} />
                  ))}
                  {stage === 'ready' && me.role !== 'reviewer' ? (
                    <button
                      className="add-card"
                      onClick={() => panel({ kind: 'task', action: 'create', project, to: actor })}
                    >
                      <Plus size={15} />
                      添加任务
                    </button>
                  ) : (
                    !rows.length && <div className="lane-empty">暂无{laneLabels[stage]}任务</div>
                  )}
                </section>
              )
            })}
          </div>
        )}
      </div>
    </>
  )
}
