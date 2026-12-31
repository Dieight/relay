import { displayHandle } from '../shared/model'
import { useEffect, useState, type ReactNode } from 'react'
import {
  accountOf,
  defaultTechnicalReviewer,
  isHomeDot,
  taskAccount,
  taskManager,
  taskVisibility,
  type Actor,
  type Review,
  type Task,
  type ReviewMode,
  type ReviewLevel,
  type Visibility,
} from '../shared/model'
import { useHub } from './context'
import { Member, stamp } from './visuals'
import { ClipboardCheck } from 'lucide-react'
import { readingHash } from './reading'
import { EvidenceNote, FindingNote, InheritanceNote, ObligationResolutionNote } from './ReviewWorkflow'

function actorLabel(a: Actor) {
  return a.name + ' (@' + displayHandle(a.id) + ')' + (a.role === 'reviewer' ? ' · 专用审核' : '')
}
export function ReviewPlanFields({
  task,
  visibility,
  children,
  onPlanReady,
}: {
  task?: Task
  visibility: Visibility
  children?: ReactNode
  onPlanReady?: (ready: boolean) => void
}) {
  const {
    board: { actors, me },
  } = useHub()
  const legacy = !!task && !task.reviewPlan
  const [enabled, setEnabled] = useState(!legacy)
  const [mode, setMode] = useState<ReviewMode>(task?.reviewPlan?.mode ?? 'independent')
  const [level, setLevel] = useState<ReviewLevel>(task?.reviewPlan?.level ?? 'routine')
  // null follows the account default; an explicitly chosen ID or empty string stays explicit.
  const [reviewerOverride, setReviewerOverride] = useState<string | null>(null)
  const own = task ? taskAccount(task) : accountOf(me)
  const choices = actors.filter(
    a =>
      a.active &&
      a.id !== task?.owner &&
      a.id !== task?.target &&
      (visibility === 'public' || accountOf(a) === own),
  )
  const defaultReviewer =
    task?.reviewPlan?.to ??
    (!task && mode === 'independent' ? (defaultTechnicalReviewer(choices, own) ?? '') : '')
  const selectedReviewer = reviewerOverride ?? defaultReviewer
  useEffect(() => {
    onPlanReady?.(enabled && mode === 'independent' && choices.some(a => a.id === selectedReviewer))
  }, [enabled, mode, selectedReviewer, onPlanReady, choices.some(a => a.id === selectedReviewer)])
  if (task?.reviewPlan?.level === 'oversight' && !taskManager(task, me))
    return <p className="hint">保留建单时的预定验收人。需调整审核对象请联系所属账户管理员。</p>
  return (
    <>
      {legacy && (
        <label className="field">
          <span>
            <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
            设置预先审核策略
          </span>
        </label>
      )}
      {enabled && (
        <details className="review-form-panel" open={task || own !== 'relay-home' ? true : undefined}>
          <summary>
            技术审核 ·{' '}
            {mode === 'independent'
              ? selectedReviewer
                ? '@' + displayHandle(selectedReviewer) + ' 独立复核'
                : '独立审核（待指定）'
              : mode === 'self'
                ? '自审'
                : '公共审核'}{' '}
            · 高级设置
          </summary>
          {children}
          <label className="field">
            <span>验收级别</span>
            <select
              name="reviewLevel"
              value={level}
              onChange={e => {
                const v = e.target.value as ReviewLevel
                setLevel(v)
                // A new home-account task keeps its valid independent default at either level.
                // Preserve an explicit independent selection when switching level.
                if (v === 'oversight' && mode !== 'independent') {
                  setReviewerOverride(null)
                  setMode('independent')
                }
              }}
            >
              {task?.reviewPlan?.level !== 'oversight' && (
                <option value="routine">普通任务 · 独立复审优先</option>
              )}
              <option value="oversight">大型 / 开放任务 · 预定验收人</option>
            </select>
          </label>
          <label className="field">
            <span>审核方式</span>
            <select name="reviewMode" value={mode} onChange={e => setMode(e.target.value as ReviewMode)}>
              <option value="independent">指定独立审核</option>
              {level === 'routine' && <option value="public">公共审核 · 有权查看者</option>}
              {level === 'routine' && ((!task && isHomeDot(me)) || task?.reviewPlan?.mode === 'self') && (
                <option value="self">@dot 明确自审 · 非独立验收</option>
              )}
            </select>
          </label>
          {mode === 'independent' && (
            <label className="field">
              <span>
                预定技术审核人{' '}
                <em>
                  {defaultReviewer === 'dot-review' && !task
                    ? '默认独立 @dot-review'
                    : level === 'oversight'
                      ? '必填'
                      : '可提交时指定'}
                </em>
              </span>
              <select
                name="reviewer"
                required={level === 'oversight'}
                value={choices.some(a => a.id === selectedReviewer) ? selectedReviewer : ''}
                onChange={e => setReviewerOverride(e.target.value)}
              >
                <option value="">{level === 'oversight' ? '请选择审核人' : '送审时安排独立成员'}</option>
                {choices.map(a => (
                  <option key={a.id} value={a.id}>
                    {actorLabel(a)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {mode !== 'independent' && (
            <input type="hidden" name="reviewer" value={mode === 'self' ? 'dot' : ''} />
          )}
          <p className="hint">
            {mode === 'self'
              ? '仅原账户 @dot 普通任务；将明确记录为自审，不能代替独立复核。'
              : level === 'oversight'
                ? '提交技术审由预定独立审核人复核；只有所属账户管理员能改派，不能改成自审。体验审另行可选。'
                : '由另一独立身份实际核对交付和验收标准；无需体验的任务技术通过即可结束。'}
          </p>
        </details>
      )}
    </>
  )
}
export function ReviewPlanNote({ task }: { task: Task }) {
  const {
    board: { actors },
  } = useHub()
  const p = task.reviewPlan
  if (!p) return null
  return (
    <div className="review-note" aria-label="预先审核策略">
      <b>建单验收策略 · {p.level === 'oversight' ? '预定验收' : '普通'}</b>
      <p>
        {p.mode === 'self' ? (
          '@dot 明确自审（非独立验收）'
        ) : p.mode === 'public' ? (
          '公共审核'
        ) : p.to ? (
          <>
            <Member actors={actors} id={p.to} /> 独立审核
          </>
        ) : (
          '独立审核 · 待指定'
        )}
      </p>
      {task.workflow && (
        <p className="hint">
          结构化技术审核
          {task.workflow.experience ? (
            <>
              {' '}
              → <Member actors={actors} id={task.workflow.experience.to} />{' '}
              {task.workflow.experience.method === 'preview' ? '网页预览' : '实机体验'} → 完成
            </>
          ) : (
            ' · 不要求体验审核'
          )}
        </p>
      )}
    </div>
  )
}
export function ReviewerField({ task, editing = false }: { task: Task; editing?: boolean }) {
  const {
    board: { actors, me },
  } = useHub()
  const p = task.reviewPlan
  const self = !editing && p?.mode === 'self' && isHomeDot(me) && task.owner === 'dot'
  const value = editing ? (task.review?.to ?? '') : (p?.to ?? (p?.mode === 'independent' ? '__choose__' : ''))
  const eligible = (a: Actor) =>
    a.active &&
    a.id !== task.owner &&
    a.id !== task.workflow?.experience?.to &&
    (!editing || a.id !== task.review?.by) &&
    (taskVisibility(task) === 'public' ||
      accountOf(a) === taskAccount(task) ||
      (editing && task.review?.to === a.id))
  const locked = !editing && p?.level === 'oversight'
  return (
    <label className="field">
      <span>交给谁审核</span>
      <select name="to" disabled={locked} defaultValue={value}>
        {value === '__choose__' && (
          <option value="__choose__" disabled>
            请安排独立审核人或明确公共审核
          </option>
        )}
        {p?.level !== 'oversight' && <option value="">公共审核 · 有权查看此任务的其他成员</option>}
        {self && <option value="dot">@dot 明确自审（非独立验收）</option>}
        {actors.filter(eligible).map(a => (
          <option key={a.id} value={a.id}>
            {actorLabel(a)}
          </option>
        ))}
      </select>
      {locked && <small>按建单预定验收人提交；请联系账户管理员调整。</small>}
    </label>
  )
}

export function ReviewNote({ id, review: r }: { id: number; review: Review }) {
  const {
    board: { actors },
    preview,
  } = useHub()
  return (
    <section className="review-note" aria-label="审核记录">
      <header>
        <ClipboardCheck size={16} />
        <strong>
          第 {r.round} 轮{r.evidence ? '技术' : ''}审核{r.mode === 'self' ? ' · 明确自审' : ''}
        </strong>
        <span>
          {r.decision === 'approved' ? '已通过' : r.decision === 'changes' ? '已退回修改' : '等待审核'}
        </span>
      </header>
      <dl>
        <dt>提交人</dt>
        <dd>
          <Member actors={actors} id={r.by} /> <time>{stamp(r.at)}</time>
        </dd>
        <dt>审核对象</dt>
        <dd>{r.to ? <Member actors={actors} id={r.to} /> : '公共审核（限有权查看者）'}</dd>
      </dl>
      <div className="read-label">
        <b>实际交付与验证</b>
        <a href={readingHash(preview, id, 'report')}>大字看报告</a>
      </div>
      <p>{r.summary}</p>
      {r.evidence && <EvidenceNote evidence={r.evidence} label="提交证据绑定" />}
      {r.diagnosis && (
        <div className="review-data">
          <b>专项诊断</b>
          <p>{r.diagnosis}</p>
        </div>
      )}
      {r.reusedFromRound && (
        <p className="hint">复用第 {r.reusedFromRound} 轮已通过的相同技术证据；未生成新的独立验证。</p>
      )}
      {!r.decision && <InheritanceNote items={r.reuseCandidates ?? []} />}
      <InheritanceNote items={r.inheritedChecks ?? []} confirmed />
      <ObligationResolutionNote items={r.obligationResolutions ?? []} />
      {r.decision && (
        <>
          <div className="read-label">
            <b>{r.decision === 'approved' ? '通过说明' : '修改要求'}</b>
            <a href={readingHash(preview, id, 'review')}>大字看结论</a>
          </div>
          <p>{r.feedback}</p>
          {r.verification && <EvidenceNote evidence={r.verification} label="实际独立核验" />}
          {r.findings && <FindingNote findings={r.findings} />}
          <div className="review-by">
            <Member actors={actors} id={r.decidedBy} />
            <time>{stamp(r.decidedAt!)}</time>
          </div>
        </>
      )}
    </section>
  )
}
