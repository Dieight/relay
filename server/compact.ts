import { check, type Task } from '../shared/model.ts'
import {
  compareReference,
  formalReview,
  grantStatus,
  type ReportedCandidate,
} from '../shared/review-context.ts'
import { currentReviewer } from '../shared/review-workflow.ts'
import { workStatus, revisionRound, nextAction } from '../shared/work-status.ts'

export function summary(t: Task, now = Date.now(), readFormal = true) {
  const { id, version, stage, progress, title, owner, target, reviewPhase, archived } = t
  const c = t.reviewContinuation
  return {
    id,
    version,
    stage,
    progress,
    title,
    workStatus: readFormal ? workStatus(t) : stage,
    ...(owner ? { owner } : {}),
    ...(target ? { target } : {}),
    ...(archived ? { archived } : {}),
    ...(stage === 'review' ? { reviewPhase, reviewer: currentReviewer(t) } : {}),
    ...(t.review && readFormal ? { formalReview: formalReview(t) } : {}),
    ...(t.review || t.continuationGrant ? { continuation: grantStatus(t, now) } : {}),
    ...(readFormal &&
    c &&
    revisionRound(t) &&
    c.round === revisionRound(t)?.round &&
    ['pending', 'running', 'blocked'].includes(c.state)
      ? { returned: { round: c.round, phase: c.phase, state: c.state, returnVersion: c.returnVersion } }
      : {}),
  }
}

// Never infer a return from the latest progress note or the cumulative issue list.
// Both can change after the decision, including while the receiver is starting.
export function feedback(t: Task, round?: number, version?: number) {
  const technical = t.review
  const x = t.experienceReview
  const experience = x?.round === technical?.round && !!x?.decision
  const review = experience ? x : technical
  check(review?.decision, '当前轮次尚无审核结果，请核对送审状态', 409, 'no_decision')
  check(
    review.decision === 'changes'
      ? t.reviewContinuation?.state !== 'cancelled' && ['active', 'blocked'].includes(t.stage)
      : ['review', 'done'].includes(t.stage),
    '本轮已结束，请用 history 核对历史决定',
    409,
    'no_decision',
  )
  const phase = experience ? 'experience' : 'technical'
  const c = t.reviewContinuation
  const returned =
    review.decision === 'changes' && c?.round === review.round && c.phase === phase ? c : undefined
  check(
    (round === undefined || round === review.round) &&
      (version === undefined || version === returned?.returnVersion),
    '审核轮次已变化，请重新查看当前状态',
    409,
    'stale_review',
  )
  return {
    round: review.round,
    phase,
    decision: review.decision,
    ...(returned
      ? { returnVersion: returned.returnVersion, ...(returned.diagnostic ? { diagnostic: true } : {}) }
      : {}),
    feedback: review.feedback,
    findings: review.findings ?? [],
  }
}

export function specification(t: Task) {
  return t.fullPrompt?.trim()
    ? { fullPrompt: t.fullPrompt }
    : t.goal
      ? { goal: t.goal, constraints: t.constraints, acceptance: t.acceptance }
      : { brief: t.brief }
}

export function taskView(
  t: Task,
  view: string,
  now = Date.now(),
  reportedCandidate: ReportedCandidate | null = null,
  readFormal = true,
  actionHint?: string,
) {
  switch (view) {
    case 'summary':
      return {
        task: {
          ...summary(t, now, readFormal),
          nextAction: actionHint ?? nextAction(t, readFormal),
          reportedCandidate: reportedCandidate
            ? {
                ...reportedCandidate,
                relation: readFormal ? compareReference(formalReview(t), reportedCandidate) : 'unconfirmed',
              }
            : null,
          project: t.project,
          visibility: t.visibility,
          priority: t.priority,
          ...(t.note && readFormal
            ? { note: t.note.length > 140 ? t.note.slice(0, 139) + '…' : t.note }
            : {}),
          ...(t.reviewPlan ? { reviewPlan: t.reviewPlan } : {}),
          ...(t.workflow ? { workflow: t.workflow } : {}),
          ...(t.wakeReceipt ? { wakeReceipt: t.wakeReceipt } : {}),
        },
      }
    case 'instructions':
      return specification(t)
    case 'intake': {
      const {
        project,
        accountId,
        visibility,
        priority,
        workflow,
        reviewPlan,
        handoff,
        note,
        continuationGrant,
        executionPlan,
      } = t
      return {
        task: {
          ...summary(t, now, readFormal),
          ...specification(t),
          project,
          accountId,
          visibility,
          priority,
          workflow,
          reviewPlan,
          handoff,
          note,
          continuationGrant,
          executionPlan,
        },
      }
    }
    case 'sections':
      return t.goal
        ? { goal: t.goal, constraints: t.constraints, acceptance: t.acceptance }
        : { brief: t.brief }
    case 'goal':
    case 'constraints':
    case 'acceptance':
    case 'fullPrompt':
    case 'brief':
    case 'handoff':
    case 'note':
    case 'workflow':
    case 'review':
    case 'experienceReview':
      return { [view]: t[view] ?? null }
    case 'delivery':
      return {
        round: t.review?.round,
        summary: t.review?.summary,
        evidence: t.review?.evidence,
        experienceEntry: t.review?.experienceEntry,
        diagnosis: t.review?.diagnosis,
      }
    default:
      check(false, '未知的任务章节')
  }
}
