import { stages, type Task } from './model.ts'
import { currentReviewPhase, currentReviewer } from './review-workflow.ts'

// The persisted stage remains the authorization/workflow state. Revision is a
// presentation lane based on an actual returned decision, not a guessed status
// from an agent's chatter or the content of a later delivery comment.
export const workStatusLabels = {
  ready: stages.ready,
  active: stages.active,
  blocked: stages.blocked,
  handoff: stages.handoff,
  revision_waiting: '待修改',
  revision_starting: '接续中',
  revising: '修改中',
  revision_blocked: '修改受阻',
  revision_paused: '暂停接续',
  resubmission: '待重新送审',
  technical_review: '待技术审核',
  experience_review: '待体验审核',
  done: stages.done,
} as const
export type WorkStatus = keyof typeof workStatusLabels
export function revisionRound(t: Task) {
  if (!['active', 'blocked'].includes(t.stage)) return null
  const x = t.experienceReview
  if (x?.round === t.review?.round && x?.decision === 'changes')
    return { round: x.round, phase: 'experience' as const, feedback: x.feedback }
  if (t.review?.decision === 'changes')
    return { round: t.review.round, phase: 'technical' as const, feedback: t.review.feedback }
  return null
}
export function workStatus(t: Task): WorkStatus {
  if (t.stage === 'review')
    return currentReviewPhase(t) === 'experience' ? 'experience_review' : 'technical_review'
  if (t.stage !== 'active' && t.stage !== 'blocked') return t.stage
  const r = revisionRound(t)
  if (!r) return t.stage === 'active' && t.legacyMigration && !t.review ? 'resubmission' : t.stage
  const c = t.reviewContinuation
  if (t.stage === 'blocked') return 'revision_blocked'
  if (!c || c.round !== r.round || c.phase !== r.phase || c.owner !== t.owner) {
    const progress = t.revisionProgress
    return progress?.round === r.round && progress.phase === r.phase && progress.owner === t.owner
      ? 'revising'
      : 'revision_waiting'
  }
  if (c.state === 'blocked') return 'revision_blocked'
  if (c.state === 'cancelled') return 'revision_paused'
  if (c.state === 'running') return 'revision_starting'
  if (c.state === 'continued') return 'revising'
  return 'revision_waiting'
}
export const boardLanes = ['ready', 'active', 'handoff', 'revision', 'review', 'done'] as const
export type BoardLane = (typeof boardLanes)[number]
export const laneLabels: Record<BoardLane, string> = { ...stages, revision: '退回 / 修改' }
export function boardLane(t: Task): BoardLane {
  const status = workStatus(t)
  if (status === 'resubmission' || status === 'revising' || status.startsWith('revision_')) return 'revision'
  if (t.stage === 'blocked') return 'active'
  return t.stage
}

/** Same action text for the board and compact show. It never claims a wake, test or release occurred. */
export function nextAction(t: Task, readFormal = true): string {
  if (t.archived) return '已归档，无需操作。'
  if (!readFormal) return '请在当前可见的工单信息中核对进度。'
  const who = (id: string | null | undefined, fallback: string) =>
    id === 'admin' ? ' relay-home ' : id ? ' @' + id + ' ' : fallback
  const owner = who(t.owner, '执行者')
  const assigned = who(t.target, '可领取的成员')
  const reviewer = who(currentReviewer(t), '有资格的审核员')
  function describe(): string {
    switch (workStatus(t)) {
      case 'ready':
        return '等待' + assigned + '领取任务。'
      case 'active':
        return owner + '继续实施，完成后正式送审。'
      case 'blocked':
        return owner + '说明或处理阻塞，解除后继续。'
      case 'handoff':
        return '等待' + assigned + '阅读交接并接手。'
      case 'resubmission':
        return '旧单已迁移；' + owner + '需正式重新提交当前候选，留言不能代替送审。'
      case 'technical_review':
        return '等待' + reviewer + '复核本轮正式交付，给出通过或退回。'
      case 'experience_review':
        return '技术已通过；等待' + reviewer + '实际体验，再决定通过结单或退回修改。'
      case 'revision_waiting':
        return '审核已退回；' + owner + '阅读本轮意见并开始修改。'
      case 'revision_starting':
        return '原会话正在接续；' + owner + '收到后按本轮意见修改。'
      case 'revising':
        return owner + '按本轮意见修改，验证后正式重新送审。'
      case 'revision_blocked':
        return owner + '先处理本轮修改阻塞，再继续修复并重提。'
      case 'revision_paused':
        return '自动接续已暂停；' + owner + '可手动处理退回意见并重提。'
      case 'done':
        return '任务已完成，无需再送审。'
    }
  }
  return describe().trim()
}
