import {
  descriptionKeys,
  formatSections,
  hasSections,
  promptLimit,
  sectionLimit,
  sectionLabels,
  type Sections,
} from './description.ts'
import {
  autoContinuation,
  canReviewExperience,
  currentReviewPhase,
  currentReviewer,
  evidenceFields,
  experienceEntry,
  findingFields,
  returned,
  sameEvidence,
  selectiveCandidates,
  knownChangedInputs,
  confirmInherited,
  updateSpecRevision,
  verificationFields,
  workflowFields,
  type Continuation,
  type ContinuationGrant,
  type ContinuationDefault,
  type ContinuationPolicy,
  type ExecutionPlan,
  type ExperienceReview,
  type ReviewEvidence,
  type InheritedCheck,
  type EvidenceChange,
  type ReviewFinding,
  type ReviewIssue,
  type ReviewPhase,
  type ReviewWorkflow,
} from './review-workflow.ts'

import {
  submissionObligations,
  resolveObligations,
  authorizeObligationScope,
  type ReviewObligation,
  type ScopeGrant,
  type ObligationResolution,
} from './review-obligations.ts'

export type Stage = 'ready' | 'active' | 'blocked' | 'handoff' | 'review' | 'done'
export type Priority = 'high' | 'normal' | 'low'
export type Visibility = 'private' | 'public'
export const homeAccount = 'relay-home'
export function displayHandle(id: string | null | undefined) {
  return id === 'admin' ? 'relay-home' : (id ?? '')
}
export type Input = Record<string, unknown>
export interface Actor {
  id: string
  name: string
  role: 'admin' | 'user' | 'agent' | 'reviewer'
  accountId?: string
  active: boolean
  createdAt: number
}
export interface Handoff {
  from: string
  to: string | null
  done: string
  next: string
  context: string
  at: number
}
export type ReviewMode = 'independent' | 'public' | 'self'
export type ReviewLevel = 'routine' | 'oversight'
export interface ReviewPlan {
  mode: ReviewMode
  level: ReviewLevel
  to: string | null
}
export interface Review {
  mode?: ReviewMode
  round: number
  by: string
  to: string | null
  at: number
  summary: string
  decision: 'approved' | 'changes' | null
  decidedBy: string | null
  decidedAt: number | null
  feedback: string
  evidence?: ReviewEvidence
  verification?: ReviewEvidence
  verificationSourceRound?: number
  evidenceRevision?: number
  experienceEntry?: string
  findings?: ReviewFinding[]
  diagnosis?: string
  reusedFromRound?: number
  reuseCandidates?: InheritedCheck[]
  reuseExpectedChanges?: EvidenceChange[]
  inheritedChecks?: InheritedCheck[]
  obligations?: ReviewObligation[]
  obligationResolutions?: ObligationResolution[]
}
export interface Task extends Partial<Sections> {
  id: number
  version: number
  title: string
  accountId?: string
  visibility?: Visibility
  brief: string // Read-only compatibility view; untouched old records keep their original text here.
  fullPrompt?: string
  legacyBrief?: string // Original brief after an explicitly saved migration.
  project: string
  priority: Priority
  stage: Stage
  owner: string | null
  target: string | null
  author: string
  progress: number
  note: string
  blocker?: string
  handoff: Handoff | null
  review?: Review
  reviewPlan?: ReviewPlan
  workflow?: ReviewWorkflow
  // Never carry a retired candidate into a fresh formal round; exact snapshot stays in scoped event history.
  legacyMigration?: { version: number; at: number; by: string; previousRound: number }
  reviewPhase?: ReviewPhase
  experienceReview?: ExperienceReview
  reviewIssues?: ReviewIssue[]
  reviewObligations?: ReviewObligation[]
  reviewScopeGrants?: ScopeGrant[]
  reviewContinuation?: Continuation
  // Explicit progress by a current holder when an old return has no matching continuation record.
  revisionProgress?: { round: number; phase: ReviewPhase; owner: string }
  continuationGrant?: ContinuationGrant
  continuationDefault?: ContinuationDefault
  executionPlan?: ExecutionPlan
  wakeReceipt?: { id: number; status: 'done' | 'blocked'; reason: string }
  createdAt: number
  updatedAt: number
  archived: boolean
}
export type Action =
  | 'create'
  | 'edit'
  | 'visibility'
  | 'claim'
  | 'progress'
  | 'block'
  | 'resume'
  | 'handoff'
  | 'complete'
  | 'submit'
  | 'retargetreview'
  | 'migrate'
  | 'unmigrate'
  | 'approve'
  | 'revise'
  | 'experienceapprove'
  | 'experiencerevise'
  | 'scopeauthorize'
  | 'continuationauthorize'
  | 'continuationstart'
  | 'continuationcancel'
  | 'release'
  | 'reopen'
  | 'archive'
  | 'restore'
export interface Activity {
  seq: number
  taskId: number | null
  accountId?: string
  visibility?: Visibility
  audience?: string[]
  title: string
  by: string
  kind: Action | 'joined' | 'disabled' | 'rotated'
  reviewRound?: number
  legacyReview?: Review
  migration?: Task['legacyMigration']
  reviewMode?: ReviewMode
  reviewPlan?: ReviewPlan
  reviewPhase?: ReviewPhase
  reviewEvidence?: ReviewEvidence
  reviewVerification?: ReviewEvidence
  verificationSourceRound?: number
  reviewFindings?: ReviewFinding[]
  inheritedChecks?: InheritedCheck[]
  reuseCandidates?: InheritedCheck[]
  reuseExpectedChanges?: EvidenceChange[]
  reviewObligations?: ReviewObligation[]
  obligationResolutions?: ObligationResolution[]
  reviewScopeGrants?: ScopeGrant[]
  experienceReview?: ExperienceReview
  reviewContinuation?: Continuation
  continuationGrant?: ContinuationGrant | null
  continuationDefault?: ContinuationDefault
  executionPlan?: ExecutionPlan
  diagnosis?: string
  reusedFromRound?: number
  message: string
  progress: number | null
  target: string | null
  handoff: Handoff | null
  at: number
}
export interface Board {
  me: Actor
  actors: Actor[]
  tasks: Task[]
  events: Activity[]
  revision: number
  inboxUnread?: number
  nextActions?: Record<number, string>
  continuationPolicies?: ContinuationPolicy[]
}
export const admin: Actor = {
  id: 'admin',
  name: 'relay-home',
  role: 'admin',
  accountId: homeAccount,
  active: true,
  createdAt: 0,
}
export const accountOf = (actor: Actor) => actor.accountId ?? homeAccount
export const taskAccount = (task: Task) => task.accountId ?? homeAccount
export const taskVisibility = (task: Task): Visibility => task.visibility ?? 'private'
export const visibilityNames: Record<Visibility, string> = { private: '私有', public: '公开' }
export const accountManager = (actor: Actor) => actor.role === 'admin' || actor.role === 'user'
export function taskManager(task: Task, actor: Actor) {
  return accountManager(actor) && accountOf(actor) === taskAccount(task)
}
export function canManageTask(task: Task, actor: Actor) {
  return taskManager(task, actor) || (task.author === actor.id && task.stage === 'ready')
}
export function canChangeVisibility(task: Task, actor: Actor) {
  return accountOf(actor) === taskAccount(task) && (taskManager(task, actor) || task.author === actor.id)
}
export function taskAudience(task: Task): string[] {
  // Turning an externally assigned task private must not silently strand an active holder.
  // Only the specific current worker/recipient keeps access, not their whole account.
  return [
    ...new Set([
      ...(!task.archived && ['active', 'blocked', 'review'].includes(task.stage) && task.owner
        ? [task.owner]
        : []),
      ...(!task.archived && task.stage === 'review' && currentReviewer(task) ? [currentReviewer(task)!] : []),
      ...(!task.archived && ['ready', 'handoff'].includes(task.stage) && task.target ? [task.target] : []),
    ]),
  ]
}
export function canSeeTask(task: Task, actor: Actor) {
  if (actor.role === 'reviewer')
    return (
      !task.archived &&
      task.stage === 'review' &&
      currentReviewPhase(task) === 'technical' &&
      task.review?.to === actor.id &&
      !task.review.decision
    )
  return (
    taskVisibility(task) === 'public' ||
    taskAccount(task) === accountOf(actor) ||
    taskAudience(task).includes(actor.id)
  )
}
export function parseVisibility(value: unknown): Visibility {
  check(value === 'private' || value === 'public', '可见性应为 private 或 public')
  return value
}
export const priorities = { high: '高', normal: '中', low: '低' }
export const stages = {
  ready: '待领取',
  active: '进行中',
  blocked: '受阻',
  handoff: '待交接',
  review: '待审核',
  done: '已完成',
}
export const actionText: Record<Activity['kind'], string> = {
  create: '新建了任务',
  edit: '编辑了任务',
  visibility: '切换了可见性',
  claim: '领取了任务',
  progress: '更新了进度',
  block: '标记了阻碍',
  resume: '恢复了任务',
  handoff: '发起了交接',
  complete: '完成了任务', // historic event; new complete requests are recorded as submit
  submit: '提交了审核',
  retargetreview: '调整了审核人',
  migrate: '迁移至结构化审核，等待重新送审',
  unmigrate: '撤回尚未继续的旧单迁移',
  approve: '审核通过',
  revise: '退回修改',
  experienceapprove: '通过体验审核',
  experiencerevise: '退回体验修改',
  scopeauthorize: '调整验收范围授权',
  continuationauthorize: '调整自动接续授权',
  continuationstart: '接续退回任务',
  continuationcancel: '取消待接续任务',
  release: '退回了任务',
  reopen: '重新打开了任务',
  archive: '归档了任务',
  restore: '恢复了归档',
  joined: '接入了成员',
  disabled: '停用了成员',
  rotated: '重置了密钥',
}

export class Fault extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}
export function check(value: unknown, message: string, status = 400, code = 'invalid'): asserts value {
  if (!value) throw new Fault(status, code, message)
}
export function field(value: unknown, label: string, max: number, required = false) {
  check(value == null || typeof value === 'string', label + '必须是文本')
  const cleaned = (value ?? '').replace(/\r\n?/g, '\n').trim()
  check(!required || cleaned.length > 0, '请填写' + label)
  check(cleaned.length <= max, label + '最多 ' + max + ' 个字符')
  check(
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(cleaned),
    label + '包含无效字符',
  )
  return cleaned
}
export function singleLine(value: unknown, label: string, max: number, required = false) {
  return field(value, label, max, required).replace(/\s+/g, ' ')
}
export function requireAdmin(me: Actor) {
  check(me.role === 'admin', '只有管理员可以执行此操作', 403, 'admin_only')
}
export function normalizeId(value: unknown) {
  const id = singleLine(value, '标识', 32, true).toLowerCase()
  check(
    /^[a-z][a-z0-9_-]{1,31}$/.test(id) &&
      ![
        'admin',
        'owner',
        'system',
        'me',
        'null',
        'constructor',
        'prototype',
        'undefined',
        homeAccount,
      ].includes(id),
    '标识需为 2–32 位，以英文字母开头，可包含数字、短横线或下划线，不可使用保留名',
  )
  return id
}
function recipient(
  value: unknown,
  actors: Actor[],
  accountId: string,
  visibility: Visibility,
  previous?: string | null,
  reviewing = false,
) {
  const id = singleLine(value, '接收人', 32).toLowerCase()
  if (!id) return null
  const actor = actors.find(a => a.id === id && a.active)
  check(actor, '接收人不存在或已停用')
  check(reviewing || actor.role !== 'reviewer', '专用审核身份不能领取执行任务', 403, 'review_only')
  check(
    visibility === 'public' || accountOf(actor) === accountId || id === previous,
    '私有任务只能新指派给所属账户的成员；跨账户指派请先公开任务',
    403,
    'private_recipient',
  )
  return id
}
export function isHomeDot(me: Actor) {
  return me.id === 'dot' && accountOf(me) === homeAccount && me.role === 'agent'
}
/** Default reviewer for new routine or oversight independent tasks in the original account only.
 * The designated review identity never receives read access until actual submission. */
export function defaultTechnicalReviewer(actors: Actor[], accountId: string): string | null {
  if (accountId !== homeAccount) return null
  return actors.some(
    a => a.id === 'dot-review' && a.active && a.role === 'reviewer' && accountOf(a) === homeAccount,
  )
    ? 'dot-review'
    : null
}
// Retain the previous exported helper for existing clients/tests.
export const defaultRoutineReviewer = defaultTechnicalReviewer
const planKeys = ['reviewMode', 'reviewLevel', 'reviewer']
function planFields(
  body: Input,
  me: Actor,
  actors: Actor[],
  accountId: string,
  visibility: Visibility,
  target: string | null,
  task?: Task,
): ReviewPlan | undefined {
  const prior = task?.reviewPlan
  if (task && !planKeys.some(key => key in body)) return prior
  const level = body.reviewLevel ?? prior?.level ?? 'routine'
  check(level === 'routine' || level === 'oversight', '审核级别应为 routine 或 oversight')
  check(prior?.level !== 'oversight' || level === 'oversight', '需预先验收的任务不可改为普通任务')
  const mode = body.reviewMode ?? prior?.mode ?? 'independent'
  check(mode === 'independent' || mode === 'public' || mode === 'self', '审核方式无效')
  const specified = 'reviewer' in body ? body.reviewer : prior?.to
  if (mode === 'self') {
    check(level === 'routine', '大型或开放任务必须由其他身份审核')
    check(
      task ? prior?.mode === 'self' : isHomeDot(me),
      '只有 RelayWorkspace 的 @dot 建单时可明确选自审',
      403,
      'self_review',
    )
    check(!specified || specified === 'dot', '自审审核人只能是 @dot')
    check(!target || target === 'dot', '自审任务须由 @dot 执行')
    check(!task?.owner || task.owner === 'dot', '自审任务须由 @dot 执行')
    return { mode, level, to: 'dot' }
  }
  const preset = !task && mode === 'independent' ? defaultTechnicalReviewer(actors, accountId) : null
  const to =
    mode === 'public'
      ? null
      : recipient(
          'reviewer' in body || prior ? specified : preset,
          actors,
          accountId,
          visibility,
          undefined,
          true,
        )
  check(mode !== 'public' || !('reviewer' in body) || !specified, '公共审核不指定审核人')
  check(level !== 'oversight' || (mode === 'independent' && to), '大型/开放性任务必须在建单时指定其他审核人')
  if (prior?.level === 'oversight' && to !== prior.to)
    check(
      task && taskManager(task, me),
      '大型/开放任务的预定审核人只能由所属账户管理员调整',
      403,
      'review_plan',
    )
  check(!to || (to !== target && to !== task?.owner), '审核人与执行人不能相同')
  return { mode, level, to }
}
function selfReview(task: Task, id: string) {
  return (
    id === 'dot' &&
    taskAccount(task) === homeAccount &&
    task.author === 'dot' &&
    task.owner === 'dot' &&
    task.reviewPlan?.mode === 'self' &&
    task.reviewPlan.level === 'routine' &&
    task.review?.mode === 'self' &&
    task.review.by === 'dot' &&
    task.review.to === 'dot'
  )
}
function releaseSelfPlan(task: Task) {
  if (task.reviewPlan?.mode === 'self') task.reviewPlan = { mode: 'independent', level: 'routine', to: null }
}
function basicFields(body: Input) {
  const priority = body.priority ?? 'normal'
  check(priority === 'high' || priority === 'normal' || priority === 'low', '无效的优先级')
  return {
    title: singleLine(body.title, '任务标题', 120, true),
    project: singleLine(body.project, '项目', 40) || '通用',
    priority: priority as Priority,
  }
}
// Validate the resulting document (PATCH-style edits). Do not force migration when an old
// task is simply claimed, handed off, or has only its metadata changed.
function descriptionFields(body: Input, previous?: Task) {
  check(
    !('brief' in body || 'legacyBrief' in body),
    '旧字段 brief/legacyBrief 只读；请分别填写目标 goal、边界条件 constraints、验收结果 acceptance',
  )
  if (previous && !['fullPrompt', ...descriptionKeys].some(key => key in body)) return {}
  const source: Input = { ...previous, ...body }
  const missing = descriptionKeys.filter(
    key => source[key] == null || (typeof source[key] === 'string' && !source[key].trim()),
  )
  check(!missing.length, '请填写：' + missing.map(key => sectionLabels[key] + ' (' + key + ')').join('、'))
  const sections: Sections = {
    goal: field(source.goal, sectionLabels.goal, sectionLimit, true),
    constraints: field(source.constraints, sectionLabels.constraints, sectionLimit, true),
    acceptance: field(source.acceptance, sectionLabels.acceptance, sectionLimit, true),
  }
  const prompt = source.fullPrompt ?? ''
  check(typeof prompt === 'string', '全量提示词必须是文本')
  check(prompt.length <= promptLimit, '全量提示词最多 ' + promptLimit + ' 个字符')
  field(prompt, '全量提示词', promptLimit)
  return {
    ...sections,
    fullPrompt: prompt.trim() ? prompt : '', // retain exact newlines and indentation; never synthesize it
    brief: formatSections(sections),
    ...(previous && !hasSections(previous) && previous.brief ? { legacyBrief: previous.brief } : {}),
  }
}
function executionPlanFields(body: Input, old?: Task): ExecutionPlan | undefined {
  if (!('executionPlan' in body)) return old?.executionPlan
  const p = body.executionPlan
  check(p !== null && typeof p === 'object' && !Array.isArray(p), '执行方式必须为对象')
  const data = p as Input
  check(
    Object.keys(data).every(k => ['mode', 'verification'].includes(k)),
    '执行方式包含未知字段',
  )
  check(data.mode === 'edit' || data.mode === 'interactive', '请选择后台修改或交互验证')
  return { mode: data.mode, verification: field(data.verification, '构建与测试计划', 1600) }
}
export function createTask(id: number, body: Input, me: Actor, actors: Actor[], now: number): Task {
  check(me.active, '账号已停用', 403, 'disabled')
  check(me.role !== 'reviewer', '专用审核身份不能创建执行任务', 403, 'review_only')
  const accountId = accountOf(me)
  const visibility = body.visibility === undefined ? 'private' : parseVisibility(body.visibility)
  const target = recipient(body.to, actors, accountId, visibility)
  const reviewPlan = planFields(body, me, actors, accountId, visibility, target)
  const workflow = workflowFields(body, me, actors, accountId, reviewPlan, target)
  const executionPlan = executionPlanFields(body)
  return {
    ...basicFields(body),
    brief: '',
    ...descriptionFields(body),
    accountId,
    visibility,
    id,
    version: 1,
    stage: 'ready',
    owner: null,
    target: reviewPlan?.mode === 'self' ? 'dot' : target,
    reviewPlan,
    ...(workflow ? { workflow } : {}),
    ...(executionPlan ? { executionPlan } : {}),
    author: me.id,
    progress: 0,
    note: '',
    handoff: null,
    createdAt: now,
    updatedAt: now,
    archived: false,
  }
}

export function available(t: Task, id: string) {
  return (
    !t.archived &&
    (t.stage === 'ready' || t.stage === 'handoff') &&
    (!t.target || t.target === id) &&
    t.workflow?.experience?.to !== id &&
    (t.reviewPlan?.mode === 'self' || t.reviewPlan?.to !== id)
  )
}
export function reviewable(t: Task, id: string) {
  if (currentReviewPhase(t) === 'experience') return canReviewExperience(t, id)
  const r = t.review
  return !!(
    r &&
    !t.archived &&
    t.stage === 'review' &&
    !r.decision &&
    t.workflow?.experience?.to !== id &&
    ((id !== t.owner && id !== r.by) || selfReview(t, id)) &&
    (!r.to || r.to === id)
  )
}
export function ongoing(t: Task) {
  return !t.archived && (t.stage === 'active' || t.stage === 'blocked')
}
const weight = { high: 0, normal: 1, low: 2 }
export function queueOrder(a: Task, b: Task) {
  return (
    Number(b.stage === 'handoff') - Number(a.stage === 'handoff') ||
    Number(!!b.target) - Number(!!a.target) ||
    weight[a.priority] - weight[b.priority] ||
    a.updatedAt - b.updatedAt ||
    a.id - b.id
  )
}
export function pickNext(tasks: Task[], id: string, project: string, another: boolean) {
  const pool = tasks.filter(t => !t.archived && (!project || t.project === project))
  if (!another) {
    const running = pool
      .filter(t => t.stage === 'active' && t.owner === id)
      .sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id)
    if (running.length) return running[0]
  }
  return (
    pool
      .filter(t => available(t, id) && !(t.stage === 'handoff' && t.handoff?.from === id))
      .sort(queueOrder)[0] ?? null
  )
}
function percent(value: unknown, previous: number) {
  if (value === undefined) return previous
  check(
    typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 100,
    '进度应为 0–99 的整数，审核通过后才会标记为 100%',
  )
  return value
}
export function legacyMigrationReady(t: Task, me: Actor) {
  check(taskManager(t, me), '仅所属账户管理员可迁移旧工单', 403, 'admin_only')
  check(
    !t.archived &&
      !t.workflow &&
      !t.legacyMigration &&
      t.stage === 'review' &&
      t.owner &&
      t.review &&
      !t.review.decision &&
      t.review.by === t.owner,
    '仅支持当前执行者已送审、待决定的旧工单',
    409,
    'not_migratable',
  )
  check(
    t.reviewPlan?.mode !== 'self' && t.review?.mode !== 'self',
    '先分配独立技术审核人',
    409,
    'not_migratable',
  )
  check(
    !t.reviewContinuation || ['continued', 'cancelled'].includes(t.reviewContinuation.state),
    '待接续或执行中的旧轮次不能迁移',
    409,
    'continuation_busy',
  )
}

export function changeTask(
  task: Task,
  action: string,
  body: Input,
  me: Actor,
  actors: Actor[],
  now: number,
): Task {
  check(me.active, '账号已停用', 403, 'disabled')
  check(canSeeTask(task, me), '任务不存在', 404, 'not_found')
  check(
    me.role !== 'reviewer' || ['approve', 'revise'].includes(action),
    '专用审核身份仅可作审核决定',
    403,
    'review_only',
  )
  check(Number.isSafeInteger(body.version), '请带上任务当前的 version 再操作', 428, 'version_required')
  check(body.version === task.version, '任务已更新，请先阅读最新内容再操作', 409, 'stale')
  const t = { ...task, version: task.version + 1, updatedAt: now }
  const canManage = canManageTask(task, me)
  const pending = task.stage === 'ready' || task.stage === 'handoff'
  check(!t.archived || action === 'restore' || action === 'visibility', '任务已归档', 409, 'archived')
  function mine() {
    check(ongoing(task), '任务当前不在执行中', 409, 'wrong_stage')
    check(task.owner === me.id, '只有当前领取人可以更新任务', 403, 'not_owner')
  }
  function reset() {
    delete t.blocker
    t.stage = 'ready'
    releaseSelfPlan(t)
    t.target = null
    t.owner = null
    delete t.revisionProgress
    delete t.continuationGrant
    delete t.continuationDefault
    if (t.reviewContinuation) t.reviewContinuation = { ...t.reviewContinuation, state: 'cancelled' }
  }
  switch (action) {
    case 'migrate': {
      legacyMigrationReady(task, me)
      check(
        Object.keys(body).every(k =>
          ['version', 'expectedRound', 'expectedMessageId', 'confirm', 'workflow'].includes(k),
        ),
        '迁移不能更改身份、授权或任务要求',
      )
      check(
        body.confirm === true &&
          Number.isSafeInteger(body.expectedMessageId) &&
          Number(body.expectedMessageId) >= 0,
        '请先读取迁移预览并明确确认',
      )
      check(body.expectedRound === task.review?.round, '正式审核轮次已变化', 409, 'stale_review')
      check(!!body.workflow, '请明确新的技术／体验审核计划')
      const oldReviewer = task.review!.to
      if (task.reviewPlan)
        check(
          task.reviewPlan.to === oldReviewer,
          '旧审核计划与实际审核人不一致，请先由管理员核对',
          409,
          'review_plan',
        )
      if (oldReviewer)
        recipient(oldReviewer, actors, taskAccount(task), taskVisibility(task), undefined, true)
      if (!t.reviewPlan)
        t.reviewPlan = { mode: oldReviewer ? 'independent' : 'public', level: 'routine', to: oldReviewer }
      t.workflow = workflowFields(body, me, actors, taskAccount(task), t.reviewPlan, t.target, task)
      check(t.workflow?.structured, '须启用结构化审核')
      t.legacyMigration = { version: task.version, at: now, by: me.id, previousRound: task.review!.round }
      t.stage = 'active'
      t.note = '已迁移至结构化审核。请原执行者以实际候选和证据重新送审；旧决定和讨论均未转为本轮批准。'
      delete t.review
      delete t.reviewPhase
      delete t.experienceReview
      break
    }
    case 'claim':
      check(pending, '任务已被领取或已结束', 409, 'taken')
      check(
        task.reviewPlan?.mode === 'self' || task.reviewPlan?.to !== me.id,
        '你是预设审核人，不能同时领取执行任务',
        403,
        'review_conflict',
      )
      check(task.workflow?.experience?.to !== me.id, '体验审核人不能同时领取执行任务', 403, 'review_conflict')
      check(available(task, me.id), '任务已指定给其他成员', 403, 'reserved')
      t.owner = me.id
      t.target = null
      t.stage = 'active'
      break
    case 'edit':
      check(canManage, '只有管理员或待领取任务的创建者可以编辑', 403, 'forbidden')
      check(t.stage !== 'review', '待审核时不能修改任务要求，请先退回修改', 409, 'wrong_stage')
      Object.assign(t, basicFields({ ...task, ...body }), descriptionFields(body, task))
      t.executionPlan = executionPlanFields(body, task)
      if (!t.executionPlan) delete t.executionPlan
      if ('to' in body) {
        check(pending, '只有待领取和待交接的任务可指定接收人')
        t.target = recipient(body.to, actors, taskAccount(t), taskVisibility(t), t.target)
        check(t.stage !== 'handoff' || !t.target || t.target !== t.handoff?.from, '交接对象应为其他成员')
      }
      if (planKeys.some(key => key in body))
        t.reviewPlan = planFields(body, me, actors, taskAccount(t), taskVisibility(t), t.target, t)
      t.workflow = workflowFields(body, me, actors, taskAccount(t), t.reviewPlan, t.target, task)
      if (!t.workflow) delete t.workflow
      updateSpecRevision(task, t)
      const legacyGrantScopeChanged =
        (task.continuationGrant || task.continuationDefault) &&
        (
          [
            'title',
            'project',
            'goal',
            'constraints',
            'acceptance',
            'fullPrompt',
            'brief',
            'reviewPlan',
            'target',
            'executionPlan',
          ] as const
        ).some(k => JSON.stringify(task[k]) !== JSON.stringify(t[k]))
      if (task.workflow?.specRevision !== t.workflow?.specRevision || legacyGrantScopeChanged) {
        delete t.continuationGrant
        delete t.continuationDefault
        if (t.reviewScopeGrants) t.reviewScopeGrants = []
        if (t.reviewContinuation?.state === 'running' && t.reviewContinuation.automatic)
          t.reviewContinuation = { ...t.reviewContinuation, state: 'blocked' }
      }
      if (t.reviewPlan?.mode === 'self') {
        check(!t.target || t.target === 'dot', '自审任务须由 @dot 执行')
        if (pending) t.target = 'dot'
      }
      check(
        t.reviewPlan?.mode === 'self' || !t.reviewPlan?.to || t.reviewPlan.to !== t.target,
        '审核人与执行人不能相同',
      )
      break
    case 'visibility':
      check(canChangeVisibility(task, me), '只有所属账户管理员或创建者可以切换可见性', 403, 'forbidden')
      t.accountId = taskAccount(task)
      t.visibility = parseVisibility(body.visibility)
      updateSpecRevision(task, t)
      if (t.visibility === 'public') {
        delete t.continuationDefault
        delete t.continuationGrant
        if (t.reviewContinuation?.state === 'running' && t.reviewContinuation.automatic)
          t.reviewContinuation = { ...t.reviewContinuation, state: 'blocked' }
      }
      break
    case 'progress': {
      mine()
      if (t.stage === 'blocked' && !t.blocker) t.blocker = t.note
      t.progress = percent(body.progress, t.progress)
      delete t.wakeReceipt
      t.note = field(body.note, '进展说明', 2400, true)
      const c = t.reviewContinuation
      const x = t.experienceReview
      const experienceReturn = x?.round === t.review?.round && x?.decision === 'changes'
      const r = experienceReturn ? x : t.review
      if (
        r?.decision === 'changes' &&
        (!c ||
          c.owner !== me.id ||
          c.round !== r.round ||
          c.phase !== (experienceReturn ? 'experience' : 'technical'))
      )
        t.revisionProgress = {
          round: r.round,
          phase: experienceReturn ? 'experience' : 'technical',
          owner: me.id,
        }
      if (
        t.reviewContinuation &&
        t.reviewContinuation.owner === me.id &&
        ['pending', 'running', 'blocked', 'cancelled'].includes(t.reviewContinuation.state)
      )
        t.reviewContinuation = { ...t.reviewContinuation, state: 'continued' }
      break
    }
    case 'block':
      mine()
      t.stage = 'blocked'
      t.progress = percent(body.progress, t.progress)
      t.note = field(body.note, '遇到的阻碍', 2400, true)
      t.blocker = t.note
      delete t.wakeReceipt
      if (t.reviewContinuation && ['pending', 'running'].includes(t.reviewContinuation.state))
        t.reviewContinuation = { ...t.reviewContinuation, state: 'blocked' }
      break
    case 'resume':
      mine()
      check(t.stage === 'blocked', '只有受阻的任务可以恢复', 409, 'wrong_stage')
      delete t.blocker
      delete t.wakeReceipt
      t.stage = 'active'
      t.note = field(body.note, '进展说明', 2400) || '已解除阻碍，继续执行'
      if (t.reviewContinuation?.state === 'blocked')
        t.reviewContinuation = { ...t.reviewContinuation, state: 'continued' }
      break
    case 'handoff':
      mine()
      t.target = recipient(body.to, actors, taskAccount(t), taskVisibility(t))
      check(t.target !== me.id, '交接对象应为其他成员')
      check(
        !t.target || t.target !== t.workflow?.experience?.to,
        '体验审核人不能接手执行',
        403,
        'review_conflict',
      )
      check(
        !t.target || t.reviewPlan?.mode === 'self' || t.target !== t.reviewPlan?.to,
        '预设审核人不能接手执行',
      )
      releaseSelfPlan(t)
      t.progress = percent(body.progress, t.progress)
      t.handoff = {
        from: me.id,
        to: t.target,
        at: now,
        done: field(body.done, '已完成的工作', 3000, true),
        next: field(body.next, '下一步', 3000, true),
        context:
          field(body.context, '阻碍与参考', 3000) || (t.stage === 'blocked' ? t.blocker || t.note : ''),
      }
      delete t.blocker
      t.stage = 'handoff'
      t.owner = null
      delete t.revisionProgress
      t.note = ''
      delete t.continuationGrant
      delete t.continuationDefault
      if (t.reviewContinuation) t.reviewContinuation = { ...t.reviewContinuation, state: 'cancelled' }
      break
    case 'release':
      check(ongoing(task) || (pending && !!t.target), '当前没有需要退回的任务', 409, 'wrong_stage')
      check(
        taskManager(task, me) || me.id === task.owner || me.id === task.target,
        '无权退回此任务',
        403,
        'forbidden',
      )
      t.note = field(body.note, '退回原因', 2400, true)
      if (pending) {
        releaseSelfPlan(t)
        t.target = null
      } else reset()
      break
    case 'complete':
    case 'submit': {
      mine()
      const plan = t.reviewPlan
      const explicit = 'to' in body
      const candidate = explicit ? body.to : (plan?.to ?? null)
      let to = recipient(candidate, actors, taskAccount(t), taskVisibility(t), undefined, true)
      let mode: ReviewMode = to ? 'independent' : 'public'
      if (plan?.mode === 'self' && (!explicit || to === 'dot')) {
        check(
          isHomeDot(me) && t.author === 'dot' && plan.level === 'routine',
          '不能审核自己提交的工作',
          403,
          'self_review',
        )
        to = 'dot'
        mode = 'self'
      } else {
        check(to !== me.id, '不能审核自己提交的工作', 400, 'self_review')
        check(
          plan?.level !== 'oversight' || (to === plan.to && !!to),
          '须按建单指定审核人提交；调整需所属账户管理员',
          403,
          'review_plan',
        )
        check(
          !plan || plan.mode !== 'independent' || !!to || explicit,
          '请指定独立审核人，或明确选择公共审核',
          400,
          'reviewer_required',
        )
      }
      // An explicit ordinary override is faithfully reflected in the plan and the actual round.
      if (plan && (mode !== plan.mode || to !== plan.to)) t.reviewPlan = { mode, level: plan.level, to }
      const summary = field(body.note, '实际交付与验证说明', 3000, true)
      check(
        !t.workflow?.experience || to !== t.workflow.experience.to,
        '技术审核人和体验审核人必须分开',
        403,
        'review_conflict',
      )
      const round = (t.review?.round ?? t.legacyMigration?.previousRound ?? 0) + 1
      const evidence = t.workflow?.structured ? evidenceFields(body.evidence) : undefined
      const entry = t.workflow?.experience
        ? experienceEntry(body.experienceEntry, t.workflow.experience.method)
        : undefined
      if (t.workflow?.experience) check(evidence?.artifactHash, '体验审核必须绑定实际预览/实机产物 SHA-256')
      const diagnosis = field(
        body.diagnosis,
        '重复问题专项诊断（根因、修复和复验）',
        1800,
        t.reviewContinuation?.diagnostic === true,
      )
      const reuse = body.reuseEvidence === true
      const prior = t.review
      const obligations = t.workflow ? submissionObligations(t, evidence, round, me.id) : []
      if (reuse)
        check(
          t.workflow?.structured &&
            t.workflow.experience &&
            prior?.decision === 'approved' &&
            prior.verification &&
            t.experienceReview?.decision === 'changes' &&
            prior.evidenceRevision === t.workflow.specRevision &&
            sameEvidence(prior.evidence, evidence) &&
            prior.by === me.id &&
            prior.to === to &&
            prior.mode === mode &&
            prior.experienceEntry === entry &&
            obligations.length === 0,
          '旧技术证据已失效或不适用，须重新技术审核',
          409,
          'evidence_stale',
        )
      const reuseCandidates = !reuse
        ? selectiveCandidates(t, prior, evidence, me.id, to, entry).filter(
            c => !obligations.some(o => o.name === c.name),
          )
        : []
      t.review = {
        mode,
        round,
        by: me.id,
        to,
        at: now,
        summary,
        decision: null,
        decidedBy: null,
        decidedAt: null,
        feedback: '',
        ...(evidence ? { evidence, evidenceRevision: t.workflow!.specRevision } : {}),
        ...(entry ? { experienceEntry: entry } : {}),
        ...(diagnosis ? { diagnosis } : {}),
        ...(obligations.length ? { obligations } : {}),
        ...(reuseCandidates.length
          ? { reuseCandidates, reuseExpectedChanges: knownChangedInputs(prior!.evidence!, evidence!) }
          : {}),
        ...(reuse
          ? {
              decision: 'approved' as const,
              decidedBy: prior!.decidedBy,
              decidedAt: prior!.decidedAt,
              feedback: prior!.feedback,
              verification: prior!.verification,
              verificationSourceRound: prior!.verificationSourceRound ?? prior!.round,
              findings: prior!.findings,
              reusedFromRound: prior!.round,
              ...(prior!.inheritedChecks?.length ? { inheritedChecks: prior!.inheritedChecks } : {}),
            }
          : {}),
      }
      if (t.workflow) {
        t.reviewObligations = obligations
        t.reviewPhase = reuse ? 'experience' : 'technical'
      } else delete t.reviewPhase
      delete t.experienceReview
      delete t.revisionProgress
      if (reuse && t.workflow?.experience)
        t.experienceReview = {
          round,
          by: me.id,
          to: t.workflow.experience.to,
          method: t.workflow.experience.method,
          entry: entry!,
          artifactHash: evidence!.artifactHash,
          at: now,
          decision: null,
          decidedBy: null,
          decidedAt: null,
          feedback: '',
        }
      if (reuse) t.progress = 99
      if (t.reviewContinuation) t.reviewContinuation = { ...t.reviewContinuation, state: 'continued' }
      delete t.blocker
      t.stage = 'review'
      t.note = summary
      break
    }
    case 'retargetreview': {
      const r = t.review
      check(
        t.stage === 'review' && currentReviewPhase(t) === 'technical' && r && !r.decision,
        '只有待技术审核任务能改派审核',
        409,
        'wrong_stage',
      )
      check(
        taskManager(task, me) || me.id === r.by,
        '只有提交者或所属账户管理员可以调整审核人',
        403,
        'forbidden',
      )
      check('to' in body, '请提供审核人 to；公共审核请传入空字符串')
      if (t.reviewPlan?.level === 'oversight')
        check(taskManager(task, me), '大型/开放任务须由所属账户管理员调整审核人', 403, 'review_plan')
      const to = recipient(body.to, actors, taskAccount(t), taskVisibility(t), r.to, true)
      check(t.reviewPlan?.level !== 'oversight' || !!to, '大型/开放任务必须保留指定审核人')
      check(to !== r.by && to !== t.owner, '不能审核自己提交的工作', 400, 'self_review')
      check(!t.workflow?.experience || to !== t.workflow.experience.to, '技术审核人与体验审核人必须分开')
      check(to !== r.to, '审核对象未变更')
      const mode = to ? 'independent' : 'public'
      t.review = { ...r, to, mode }
      delete t.review.reuseCandidates
      delete t.review.reuseExpectedChanges
      if (t.reviewPlan) t.reviewPlan = { ...t.reviewPlan, to, mode }
      break
    }
    case 'approve':
    case 'revise': {
      const r = t.review
      check(
        t.stage === 'review' && currentReviewPhase(t) === 'technical' && r && !r.decision,
        '任务当前没有待处理的技术审核',
        409,
        'wrong_stage',
      )
      check(
        (r.by !== me.id && t.owner !== me.id) || (isHomeDot(me) && selfReview(t, me.id)),
        '不能审核自己提交的工作',
        403,
        'self_review',
      )
      check(reviewable(t, me.id), '仅指定审核人可以审核此任务', 403, 'not_reviewer')
      const ok = action === 'approve'
      const feedback = field(body.note, ok ? '验收说明' : '修改要求', 3000, true)
      const inherited = t.workflow?.structured ? confirmInherited(body, r, me, now) : []
      const verification = t.workflow?.structured
        ? verificationFields(body.verification, r.evidence!, ok, inherited)
        : undefined
      const findings = t.workflow?.structured ? findingFields(body.findings, ok) : []
      const obligationResolutions = verification
        ? resolveObligations(t, r, verification, body, me, ok, now)
        : []
      t.review = {
        ...r,
        decision: ok ? 'approved' : 'changes',
        decidedBy: me.id,
        decidedAt: now,
        feedback,
        ...(verification ? { verification, findings } : {}),
        ...(inherited.length ? { inheritedChecks: inherited } : {}),
        ...(obligationResolutions.length ? { obligationResolutions } : {}),
      }
      t.note = feedback
      if (ok && t.workflow?.experience) {
        const experience = t.workflow.experience
        check(
          actors.some(
            a => a.id === experience.to && a.active && accountManager(a) && accountOf(a) === taskAccount(t),
          ),
          '体验审核人已不可用，请联系管理员',
          409,
          'experience_reviewer',
        )
        t.reviewPhase = 'experience'
        t.experienceReview = {
          round: r.round,
          by: r.by,
          to: experience.to,
          method: experience.method,
          entry: r.experienceEntry!,
          artifactHash: r.evidence!.artifactHash,
          at: now,
          decision: null,
          decidedBy: null,
          decidedAt: null,
          feedback: '',
        }
        t.stage = 'review'
        t.progress = 99
      } else {
        t.stage = ok ? 'done' : 'active'
        if (ok) {
          t.progress = 100
          delete t.continuationGrant
        } else returned(t, 'technical', r.round, findings, now)
      }
      break
    }
    case 'experienceapprove':
    case 'experiencerevise': {
      const x = t.experienceReview
      check(
        canReviewExperience(t, me.id) && taskManager(t, me) && x,
        '仅指定的所属账户用户可以决定体验审核',
        403,
        'experience_reviewer',
      )
      check(body.artifactHash === x.artifactHash, '体验产物已变更，请重新核对', 409, 'evidence_stale')
      const ok = action === 'experienceapprove'
      if (ok) check(body.experienced === true, '请明确确认已实际体验本轮产物')
      const feedback = field(body.note, ok ? '实际体验验收说明' : '体验修改要求', 3000, true)
      const findings = findingFields(body.findings, ok)
      t.experienceReview = {
        ...x,
        decision: ok ? 'approved' : 'changes',
        decidedBy: me.id,
        decidedAt: now,
        feedback,
        findings,
        experienced: body.experienced === true,
      }
      t.note = feedback
      t.stage = ok ? 'done' : 'active'
      if (ok) {
        t.progress = 100
        delete t.continuationGrant
      } else returned(t, 'experience', x.round, findings, now)
      break
    }
    case 'scopeauthorize': {
      authorizeObligationScope(t, body, me, now)
      break
    }
    case 'continuationauthorize': {
      check(
        me.role === 'admin' && taskAccount(t) === homeAccount,
        '仅工作区管理员可授权自动接续',
        403,
        'admin_only',
      )
      check(typeof body.enabled === 'boolean', '请明确启用或撤销')
      if (body.enabled) {
        check(
          taskVisibility(t) === 'private' &&
            ['active', 'blocked', 'review'].includes(t.stage) &&
            !!t.owner &&
            ['codex', 'agy', 'dot'].includes(t.owner) &&
            t.executionPlan?.mode !== 'interactive' &&
            body.owner === t.owner,
          '只授权当前原执行者的私有工单',
          403,
          'continuation_forbidden',
        )
        const max = body.maxRuns ?? 1
        check(Number.isSafeInteger(max) && Number(max) >= 1 && Number(max) <= 3, '每次授权允许 1–3 次接续')
        t.continuationGrant = {
          owner: t.owner!,
          by: me.id,
          expiresAt: now + 86400000,
          remaining: Number(max),
        }
      } else {
        delete t.continuationDefault
        delete t.continuationGrant
        if (t.reviewContinuation?.state === 'running' && t.reviewContinuation.automatic)
          t.reviewContinuation = { ...t.reviewContinuation, state: 'blocked' }
      }
      break
    }
    case 'continuationstart': {
      mine()
      const c = t.reviewContinuation
      check(
        c &&
          c.owner === me.id &&
          c.returnVersion === body.returnVersion &&
          ['pending', 'blocked'].includes(c.state),
        '没有匹配的待接续轮次',
        409,
        'continuation_stale',
      )
      const automatic = body.automatic === true
      if (automatic) {
        check(
          autoContinuation(task, now),
          '本轮自动接续未授权、已过期或需要专项诊断',
          403,
          'continuation_forbidden',
        )
        t.continuationGrant = { ...t.continuationGrant!, remaining: t.continuationGrant!.remaining - 1 }
      }
      t.reviewContinuation = { ...c, state: 'running', automatic, startedAt: now }
      t.stage = 'active'
      delete t.blocker
      break
    }
    case 'continuationcancel': {
      const c = t.reviewContinuation
      check(
        c && ['pending', 'running', 'blocked'].includes(c.state) && body.returnVersion === c.returnVersion,
        '没有匹配的待接续轮次',
        409,
        'continuation_stale',
      )
      check(taskManager(t, me) || c.owner === me.id, '仅原执行人或管理员可取消', 403, 'forbidden')
      t.reviewContinuation = { ...c, state: 'cancelled' }
      delete t.continuationGrant
      break
    }
    case 'reopen':
      check(taskManager(task, me), '只有所属账户管理员可以执行此操作', 403, 'admin_only')
      check(task.stage === 'done', '只能重新打开已完成的任务', 409, 'wrong_stage')
      reset()
      if (body.to) {
        check(
          task.owner &&
            body.to === task.owner &&
            task.review?.mode === 'independent' &&
            task.review.decision === 'approved',
          '仅可将反馈定向交回原执行人',
        )
        t.target = recipient(body.to, actors, taskAccount(t), taskVisibility(t))
        check(
          t.target !== t.reviewPlan?.to && t.target !== t.workflow?.experience?.to,
          '执行人与审核人须分开',
        )
      }
      t.progress = 0
      t.note = field(body.note, '重开原因', 2400, true)
      break
    case 'archive':
      check(taskManager(task, me), '只有所属账户管理员可以执行此操作', 403, 'admin_only')
      check(['ready', 'done'].includes(task.stage), '请先完成任务或退回到待领取', 409, 'wrong_stage')
      t.archived = true
      delete t.continuationDefault
      delete t.continuationGrant
      break
    case 'restore':
      check(taskManager(task, me), '只有所属账户管理员可以执行此操作', 403, 'admin_only')
      check(t.archived, '任务未归档', 409, 'wrong_stage')
      t.archived = false
      if (!actors.some(a => a.active && a.id === t.target)) t.target = null
      break
    default:
      throw new Fault(404, 'not_found', '操作不存在')
  }
  return t
}
export function taskEvent(t: Task, action: Action, me: Actor, seq = 0): Activity {
  const technical = ['submit', 'retargetreview', 'approve', 'revise'].includes(action)
  const experiential = ['experienceapprove', 'experiencerevise'].includes(action)
  return {
    seq,
    taskId: t.id,
    accountId: taskAccount(t),
    visibility: taskVisibility(t),
    audience: taskAudience(t),
    title: t.title,
    by: me.id,
    kind: action,
    ...(t.reviewPlan ? { reviewPlan: { ...t.reviewPlan } } : {}),
    ...(technical || experiential ? { reviewRound: t.review?.round, reviewMode: t.review?.mode } : {}),
    ...(technical && t.workflow
      ? {
          reviewPhase: 'technical' as const,
          ...(t.review?.evidence ? { reviewEvidence: t.review.evidence } : {}),
          ...(t.review?.verification
            ? {
                reviewVerification: t.review.verification,
                verificationSourceRound: t.review.verificationSourceRound ?? t.review.round,
              }
            : {}),
          ...(t.review?.findings ? { reviewFindings: t.review.findings } : {}),
          ...(t.review?.diagnosis ? { diagnosis: t.review.diagnosis } : {}),
          ...(t.review?.reusedFromRound ? { reusedFromRound: t.review.reusedFromRound } : {}),
          ...(t.review?.reuseCandidates?.length
            ? {
                reuseCandidates: t.review.reuseCandidates,
                reuseExpectedChanges: t.review.reuseExpectedChanges,
              }
            : {}),
          ...(t.review?.inheritedChecks?.length ? { inheritedChecks: t.review.inheritedChecks } : {}),
          ...(t.review?.obligationResolutions?.length
            ? { obligationResolutions: t.review.obligationResolutions }
            : {}),
          reviewObligations: t.reviewObligations ?? [],
          ...(t.reviewScopeGrants?.length ? { reviewScopeGrants: t.reviewScopeGrants } : {}),
          ...(t.experienceReview ? { experienceReview: t.experienceReview } : {}),
        }
      : {}),
    ...(experiential
      ? {
          reviewPhase: 'experience' as const,
          experienceReview: t.experienceReview,
          reviewFindings: t.experienceReview?.findings,
        }
      : {}),
    ...(['revise', 'experiencerevise', 'continuationstart', 'continuationcancel'].includes(action) &&
    t.reviewContinuation
      ? { reviewContinuation: { ...t.reviewContinuation } }
      : {}),
    ...(action === 'scopeauthorize'
      ? { reviewObligations: t.reviewObligations ?? [], reviewScopeGrants: t.reviewScopeGrants ?? [] }
      : {}),
    ...(['continuationauthorize', 'claim'].includes(action)
      ? { continuationGrant: t.continuationGrant ?? null }
      : {}),
    ...(action === 'create' && t.continuationDefault ? { continuationDefault: t.continuationDefault } : {}),
    ...(['create', 'edit'].includes(action) && t.executionPlan ? { executionPlan: t.executionPlan } : {}),
    message:
      action === 'retargetreview'
        ? t.review?.to
          ? '已改为指定审核'
          : '已改为公共审核'
        : ['create', 'claim', 'handoff', 'edit', 'visibility', 'archive', 'restore', 'unmigrate'].includes(
              action,
            )
          ? ''
          : t.note,
    progress: ['progress', 'block', 'handoff', 'complete', 'approve', 'experienceapprove'].includes(action)
      ? t.progress
      : null,
    target:
      action === 'submit' ||
      action === 'retargetreview' ||
      (action === 'approve' && currentReviewPhase(t) === 'experience')
        ? (currentReviewer(t) ?? t.review?.to ?? null)
        : t.target,
    handoff: action === 'handoff' ? t.handoff : null,
    at: t.updatedAt,
  }
}
