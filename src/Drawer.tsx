import { wakeActor, wakeTask } from '../shared/wake'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  Archive,
  ArchiveRestore,
  ArrowRight,
  ArrowRightLeft,
  BookOpenText,
  Check,
  ChevronRight,
  Copy,
  Edit3,
  History,
  Link,
  Pause,
  Play,
  RefreshCcw,
  RotateCcw,
  Undo2,
  UserCheck,
  X,
} from 'lucide-react'
import {
  Fault,
  available,
  ongoing,
  reviewable,
  canManageTask,
  canChangeVisibility,
  taskManager,
  taskAccount,
  taskVisibility,
  visibilityNames,
  type Action,
  type Actor,
  type Task,
} from '../shared/model'
import { copyText, describe, type TaskResult } from './api'
import { useHub } from './context'
import { HandoffNote, Timeline } from './Sections'
import { ReviewNote, ReviewPlanNote } from './Review'
import { ExperienceNote, ContinuationNote, ObligationsNote } from './ReviewWorkflow'
import { currentReviewPhase } from '../shared/review-workflow'
import { workStatus, workStatusLabels, nextAction } from '../shared/work-status'
import { unresolvedObligations } from '../shared/review-obligations'
import { handoffDescription, ReadDescription } from './TaskDescription'
import { Discussion } from './Discussion'
import { WakePanel } from './Wake'
import { Member, PriorityIcon, Progress, Project, stamp, Status } from './visuals'
import { readingHash } from './reading'

export function Overlay({
  drawer = false,
  close,
  children,
  label,
  locked = false,
  suspended = false,
}: {
  suspended?: boolean
  drawer?: boolean
  close: () => void
  children: ReactNode
  label: string
  locked?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    if (suspended) return
    const el = dialog.current!
    el.showModal()
    const focusable = el.querySelector<HTMLElement>('[data-focus]')
    if (focusable) focusable.focus()
    return () => el.close()
  }, [suspended])
  return (
    <dialog
      ref={dialog}
      aria-label={label}
      className={drawer ? 'drawer' : 'modal'}
      onCancel={e => {
        e.preventDefault()
        if (!locked) close()
      }}
      onMouseDown={e => {
        if (e.target === dialog.current && !locked) close()
      }}
    >
      <div className={drawer ? 'drawer-body' : 'modal-body'}>{children}</div>
    </dialog>
  )
}

export function taskActionFlags(t: Task, me: Actor) {
  const admin = taskManager(t, me)
  const mine = t.owner === me.id
  const managing = canManageTask(t, me) && t.stage !== 'review'
  const changeVisibility = canChangeVisibility(t, me)
  const mayReview = reviewable(t, me.id)
  const retarget =
    t.stage === 'review' &&
    currentReviewPhase(t) === 'technical' &&
    (taskManager(t, me) || (me.id === t.review?.by && t.reviewPlan?.level !== 'oversight'))
  const pending = t.stage === 'ready' || t.stage === 'handoff'
  const received = t.stage === 'handoff'
  const primary = available(t, me.id) || (ongoing(t) && mine)
  const continuation = t.reviewContinuation
  const canStart = mine && ongoing(t) && continuation && ['pending', 'blocked'].includes(continuation.state)
  const canCancel =
    (admin || mine) && continuation && ['pending', 'running', 'blocked'].includes(continuation.state)
  const canAuthorize =
    me.role === 'admin' &&
    admin &&
    taskVisibility(t) === 'private' &&
    ['active', 'blocked', 'review'].includes(t.stage) &&
    !!t.owner &&
    ['codex', 'agy', 'dot'].includes(t.owner) &&
    t.executionPlan?.mode !== 'interactive'
  const canScope =
    admin &&
    ['active', 'blocked', 'ready', 'handoff'].includes(t.stage) &&
    unresolvedObligations(t).length > 0
  const release = (ongoing(t) && (admin || mine)) || (pending && t.target && (admin || t.target === me.id))
  return {
    admin,
    mine,
    managing,
    changeVisibility,
    mayReview,
    retarget,
    pending,
    received,
    primary,
    canStart,
    canCancel,
    canAuthorize,
    canScope,
    release,
  }
}
export function hasTaskActions(t: Task, me: Actor) {
  const f = taskActionFlags(t, me)
  return t.archived
    ? f.admin || f.changeVisibility
    : !!(
        f.primary ||
        f.release ||
        f.managing ||
        f.mayReview ||
        f.retarget ||
        f.changeVisibility ||
        f.canStart ||
        f.canCancel ||
        f.canAuthorize ||
        f.canScope
      )
}
export function TaskActions({ task: t, origin = 'drawer' }: { task: Task; origin?: 'drawer' | 'reader' }) {
  const {
    board: { me },
    panel,
  } = useHub()
  const {
    admin,
    mine,
    managing,
    changeVisibility,
    mayReview,
    retarget,
    pending,
    received,
    primary,
    canStart,
    canCancel,
    canAuthorize,
    canScope,
    release,
  } = taskActionFlags(t, me)
  function act(action: Exclude<Action, 'create'>) {
    panel({ kind: 'task', action, task: t, ...(origin === 'reader' ? { origin: 'reader' as const } : {}) })
  }
  const actionProps = {
    className: (origin === 'reader' ? 'reader-actions' : 'drawer-actions') + ' task-actions',
    'aria-label': '工单操作',
    ...(origin === 'reader' ? { id: 'reader-task-actions', tabIndex: -1 } : {}),
  }
  const title =
    origin === 'reader' ? (
      <div className="task-actions-title">
        <strong>工单操作</strong>
        <span>{t.archived ? '已归档' : workStatusLabels[workStatus(t)]} · 仅显示当前可执行动作</span>
      </div>
    ) : null
  if (t.archived)
    return admin || changeVisibility ? (
      <footer {...actionProps}>
        {title}
        {admin && (
          <button className="btn" onClick={() => act('restore')}>
            <ArchiveRestore size={15} />
            恢复到看板
          </button>
        )}
        {changeVisibility && (
          <button className="btn" onClick={() => act('visibility')}>
            切换可见性
          </button>
        )}
      </footer>
    ) : null
  if (!hasTaskActions(t, me)) return null
  return (
    <footer {...actionProps}>
      {title}
      {primary && (
        <div className="main-actions">
          {pending ? (
            <button className="btn primary" onClick={() => act('claim')}>
              <UserCheck size={16} />
              {received ? '接手任务' : '领取任务'}
            </button>
          ) : (
            <>
              <button className="btn primary" onClick={() => act('progress')}>
                <RefreshCcw size={15} />
                更新进度
              </button>
              <button className="btn" onClick={() => act('handoff')}>
                <ArrowRightLeft size={15} />
                交接
              </button>
              <button className="btn" onClick={() => act('submit')}>
                <UserCheck size={16} />
                提交审核
              </button>
            </>
          )}
        </div>
      )}
      {mayReview && (
        <div className="main-actions">
          <button
            className="btn primary"
            onClick={() => act(currentReviewPhase(t) === 'experience' ? 'experienceapprove' : 'approve')}
          >
            <Check size={16} />
            {currentReviewPhase(t) === 'experience' ? '体验通过' : t.workflow ? '技术审核通过' : '审核通过'}
          </button>
          <button
            className="btn"
            onClick={() => act(currentReviewPhase(t) === 'experience' ? 'experiencerevise' : 'revise')}
          >
            <Undo2 size={16} />
            {currentReviewPhase(t) === 'experience' ? '退回体验修改' : '退回修改'}
          </button>
        </div>
      )}
      <div className="minor-actions">
        {canStart && (
          <button className="btn action-secondary" onClick={() => act('continuationstart')}>
            <Play size={14} />
            手动继续
          </button>
        )}
        {canCancel && (
          <button className="btn action-secondary" onClick={() => act('continuationcancel')}>
            <Pause size={14} />
            停止本轮自动继续
          </button>
        )}
        {canScope && (
          <button className="btn action-secondary" onClick={() => act('scopeauthorize')}>
            验收范围授权
          </button>
        )}
        {canAuthorize && (
          <button className="btn action-secondary" onClick={() => act('continuationauthorize')}>
            <RefreshCcw size={14} />
            {t.continuationGrant &&
            t.continuationGrant.expiresAt > Date.now() &&
            t.continuationGrant.remaining > 0
              ? '暂停自动继续'
              : '开启自动继续'}
          </button>
        )}
        {retarget && (
          <button className="btn action-secondary" onClick={() => act('retargetreview')}>
            <UserCheck size={14} />
            调整审核人
          </button>
        )}
        {mine &&
          ongoing(t) &&
          (t.stage === 'blocked' ? (
            <button className="btn action-secondary" onClick={() => act('resume')}>
              <Play size={14} />
              恢复执行
            </button>
          ) : (
            <button className="btn action-secondary" onClick={() => act('block')}>
              <Pause size={14} />
              标记受阻
            </button>
          ))}
        {release && (
          <button className="btn action-secondary" onClick={() => act('release')}>
            <Undo2 size={14} />
            退回队列
          </button>
        )}
        {admin && t.stage === 'done' && (
          <button className="btn action-secondary" onClick={() => act('reopen')}>
            <RotateCcw size={14} />
            重新打开
          </button>
        )}
        {changeVisibility && (
          <button className="btn action-secondary" onClick={() => act('visibility')}>
            切换可见性
          </button>
        )}
        {managing && (
          <button className="btn action-secondary" onClick={() => act('edit')}>
            <Edit3 size={14} />
            编辑
          </button>
        )}
        {admin && (t.stage === 'done' || t.stage === 'ready') && (
          <button className="btn action-secondary" onClick={() => act('archive')}>
            <Archive size={14} />
            归档
          </button>
        )}
      </div>
    </footer>
  )
}

export function TaskDrawer({ id, covered, suspended }: { id: number; covered: boolean; suspended: boolean }) {
  const {
    board: { actors, me, revision, tasks, nextActions },
    request,
    view,
    preview,
  } = useHub()
  const [detail, setDetail] = useState<TaskResult | null>(null)
  const [detailRevision, setDetailRevision] = useState(-1)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState('')
  const [more, setMore] = useState(false)
  const [retry, setRetry] = useState(0)
  const currentDetail = detailRevision === revision ? detail : null
  const task = error && !currentDetail ? undefined : currentDetail?.task || tasks.find(t => t.id === id)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => {
    let active = true
    request<TaskResult>('/tasks/' + id)
      .then(r => {
        if (active) {
          setDetail(r)
          setDetailRevision(revision)
          setError('')
        }
      })
      .catch(err => {
        if (active) {
          if (err instanceof Fault && err.status === 404) setDetail(null)
          setError(describe(err))
        }
      })
    return () => {
      active = false
    }
  }, [id, revision, request, retry])
  useEffect(() => () => clearTimeout(timer.current), [])
  async function older() {
    if (!detail?.before) return
    setMore(true)
    try {
      const page = await request<TaskResult>('/tasks/' + id + '?before=' + detail.before)
      setDetail(prev =>
        prev === detail ? { ...prev, before: page.before, events: [...prev.events, ...page.events] } : prev,
      )
    } catch (err) {
      setError(describe(err))
    } finally {
      setMore(false)
    }
  }
  async function copy(value: string, kind: string) {
    try {
      await copyText(value)
      setCopied(kind)
    } catch (err) {
      setError(describe(err))
    }
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied(''), 2400)
  }
  const close = () => view(null)
  const link = location.origin + '/#task-' + id
  const h = task?.handoff
  const cmd =
    h && task
      ? [
          task.title + ' (#' + task.id + ')',
          handoffDescription(task),
          '已完成\n' + h.done,
          '下一步\n' + h.next,
          h.context && '阻碍与参考\n' + h.context,
          task.note && '最新说明\n' + task.note,
          !preview && link,
        ]
          .filter(Boolean)
          .join('\n\n')
      : ''
  return (
    <Overlay drawer close={close} locked={covered} suspended={suspended} label={'任务详情 #' + id}>
      <header className="modal-head">
        <span className="mono">#{String(id).padStart(3, '0')}</span>
        <ChevronRight size={14} />
        <span>{task?.archived ? '已归档' : '任务详情'}</span>
        <div className="drawer-tools">
          {task && (
            <a className="read-launch" href={readingHash(preview, id)}>
              <BookOpenText size={17} /> 大字阅读
            </a>
          )}
          {!preview && (
            <button className="link" title="复制任务链接" onClick={() => copy(link, 'link')}>
              {copied === 'link' ? (
                <>
                  <Check size={14} />
                  已复制
                </>
              ) : (
                <>
                  <Link size={14} />
                  <span className="copy-link-label">复制链接</span>
                </>
              )}
            </button>
          )}
          <button className="icon close" title="关闭任务详情" onClick={close}>
            <X size={19} />
          </button>
        </div>
      </header>
      <div className="drawer-scroll">
        {error && (
          <div className="error" role="alert">
            {error}{' '}
            <button className="link" onClick={() => setRetry(v => v + 1)}>
              重试
            </button>
          </div>
        )}
        {!task && !error && <div className="loading">正在读取任务…</div>}
        {task && (
          <>
            <div className="detail-tags">
              <Status task={task} />
              <Project name={task.project} />
              <PriorityIcon label level={task.priority} />
            </div>
            <h1>{task.title}</h1>
            <p className="card-next-action" data-next-action>
              下一步：{currentDetail?.nextAction ?? nextActions?.[task.id] ?? nextAction(task)}
            </p>
            {task.stage === 'review' && currentReviewPhase(task) === 'experience' && (
              <ExperienceNote task={task} />
            )}
            <ReadDescription task={task} />
            <dl className="properties">
              <dt>{task.owner ? '领取人' : '接收人'}</dt>
              <dd>
                <Member actors={actors} id={task.owner || task.target} />
              </dd>
              <dt>可见性</dt>
              <dd>
                {visibilityNames[taskVisibility(task)]} · 所属账户 @{taskAccount(task)}
              </dd>
              <dt>创建人</dt>
              <dd>
                <Member actors={actors} id={task.author} />
                <span>{stamp(task.createdAt)}</span>
              </dd>
              <dt>任务进度</dt>
              <dd>
                <Progress value={task.progress} />
              </dd>
              <dt>最近更新</dt>
              <dd>
                {stamp(task.updatedAt)}
                <span className="version">v{task.version}</span>
              </dd>
            </dl>
            <ReviewPlanNote task={task} />
            {task.review && <ReviewNote id={id} review={task.review} />}
            {task.stage === 'done' &&
              task.review?.mode === 'independent' &&
              task.review.decision === 'approved' && (
                <section className="latest">
                  <b>
                    {task.experienceReview?.decision === 'approved' ? '体验已通过' : '独立技术审核已通过'}
                  </b>
                  <p>等待用户反馈或明确上线授权。需要修改时可重新打开，交付后再送审。</p>
                </section>
              )}
            {!(task.stage === 'review' && currentReviewPhase(task) === 'experience') && (
              <ExperienceNote task={task} />
            )}
            <ContinuationNote task={task} />
            <ObligationsNote task={task} />
            {task.note &&
              task.note !== task.review?.summary &&
              task.note !== task.review?.feedback &&
              task.note !== task.experienceReview?.feedback && (
                <section className={'latest ' + (task.stage === 'blocked' ? 'red-note' : '')}>
                  <b>
                    {task.stage === 'blocked' ? '当前阻碍' : task.stage === 'done' ? '完成说明' : '最新说明'}
                  </b>
                  <p>{task.blocker || task.note}</p>
                  {task.wakeReceipt && !preview && wakeActor(me) && wakeTask(task) && (
                    <a className="btn" href={readingHash(false, task.id, 'wakes')}>
                      查看回执 #{task.wakeReceipt.id}
                    </a>
                  )}
                  {task.blocker && task.blocker !== task.note && (
                    <>
                      <b>最新说明</b>
                      <p>{task.note}</p>
                    </>
                  )}
                </section>
              )}
            {h && (
              <section className="detail-handoff">
                <div>
                  <h3>
                    <ArrowRightLeft size={16} />
                    最近交接
                  </h3>
                  <button className="link" onClick={() => copy(cmd, 'handoff')}>
                    <Copy size={13} />
                    {copied === 'handoff' ? '已复制' : '复制交接内容'}
                  </button>
                </div>
                <HandoffNote handoff={h} />
              </section>
            )}
            {task.target && task.target !== me.id && (
              <div className="reserved">
                <ArrowRight size={14} />
                已指定给 <Member actors={actors} id={task.target} />
              </div>
            )}
            <WakePanel task={task} />
            <Discussion task={task} />
            <div className="detail-history">
              <h3>
                <History size={16} />
                任务记录
              </h3>
              {currentDetail ? (
                <Timeline
                  events={currentDetail.events}
                  task
                  wakeSummary={
                    task.wakeReceipt
                      ? { id: task.wakeReceipt.id, note: task.note, at: task.updatedAt }
                      : undefined
                  }
                />
              ) : (
                <div className="loading">正在读取记录…</div>
              )}
              {currentDetail?.before && (
                <button className="btn load-more" onClick={older} disabled={more}>
                  加载更早的记录
                </button>
              )}
            </div>
          </>
        )}
      </div>
      {task && <TaskActions task={task} />}
    </Overlay>
  )
}
