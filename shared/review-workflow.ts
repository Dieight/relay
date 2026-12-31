import {
  accountOf,
  accountManager,
  check,
  field,
  taskAccount,
  taskManager,
  taskVisibility,
  homeAccount,
  type Actor,
  type Input,
  type ReviewPlan,
  type Review,
  type Task,
} from './model.ts'

export type ReviewPhase = 'technical' | 'experience'
export type ExperienceMethod = 'preview' | 'hands_on'
export type EvidenceInput = { path: string; sha256: string }
export type EvidenceCheck = {
  name: string
  status: 'passed' | 'failed' | 'not_run'
  result: string
  scope?: string
  inputs?: EvidenceInput[]
}
export type EvidenceChange = { path: string; before: string; after: string }
export type InheritanceConfirmation = {
  round: number
  fromRound: number
  fromCommit: string
  commit: string
  artifactHash: string
  by: string
  at: number
  specRevision: number
}
export type InheritedCheck = {
  name: string
  sourceRound: number
  verifiedBy: string
  verifiedAt: number
  commit: string
  artifactHash: string
  check: EvidenceCheck
  baseRound?: number
  baseCommit?: string
  specRevision?: number
  confirmations?: InheritanceConfirmation[]
  confirmedBy?: string
  confirmedAt?: number
  changeReview?: string
  changes?: EvidenceChange[]
}
export type ReviewEvidence = { commit: string; artifactHash: string; scope: string; checks: EvidenceCheck[] }
export type FindingCategory = 'product_blocker' | 'test_blocker' | 'suggestion'
export type ReviewFinding = { key: string; category: FindingCategory; note: string }
export type ReviewIssue = ReviewFinding & { count: number; lastRound: number; phase: ReviewPhase }
export type ReviewWorkflow = {
  structured: true
  specRevision: number
  experience?: { method: ExperienceMethod; to: string }
}
export type ExperienceReview = {
  round: number
  by: string
  to: string
  method: ExperienceMethod
  entry: string
  artifactHash: string
  at: number
  decision: 'approved' | 'changes' | null
  decidedBy: string | null
  decidedAt: number | null
  feedback: string
  findings?: ReviewFinding[]
  experienced?: boolean
}
export type Continuation = {
  round: number
  phase: ReviewPhase
  owner: string
  returnVersion: number
  createdAt: number
  state: 'pending' | 'running' | 'continued' | 'blocked' | 'cancelled'
  diagnostic: boolean
  startedAt?: number
  automatic?: boolean
}
export type ContinuationGrant = { owner: string; by: string; expiresAt: number; remaining: number }
export type ContinuationDefault = { project: string; owner: string; revision: number; maxRuns: number }
export type ContinuationPolicy = ContinuationDefault & { enabled: boolean; updatedAt: number }
export type ExecutionPlan = { mode: 'edit' | 'interactive'; verification: string }
const object = (value: unknown, label: string): Input => {
  check(value !== null && typeof value === 'object' && !Array.isArray(value), label + '必须为对象')
  return value as Input
}
function only(input: Input, keys: string[], label: string) {
  check(
    Object.keys(input).every(k => keys.includes(k)),
    label + '包含不支持的字段',
  )
}
const identity = (value: unknown, label: string, pattern: RegExp) => {
  const id = field(value, label, 128)
  check(!id || pattern.test(id), label + '格式不正确')
  return id.toLowerCase()
}
export function evidenceFields(value: unknown, label = '审核证据'): ReviewEvidence {
  const e = object(value, label)
  only(e, ['commit', 'artifactHash', 'scope', 'checks'], label)
  const commit = identity(e.commit, '完整 Git commit', /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i)
  const artifactHash = identity(e.artifactHash, '产物 SHA-256', /^[a-f0-9]{64}$/i)
  check(commit || artifactHash, '至少绑定完整 Git commit 或产物 SHA-256')
  check(Array.isArray(e.checks) && e.checks.length > 0 && e.checks.length <= 12, '请记录 1–12 项实际测试结果')
  const checks = e.checks.map(raw => {
    const c = object(raw, '测试结果')
    only(c, ['name', 'status', 'result', 'scope', 'inputs'], '测试结果')
    let binding: { scope: string; inputs: EvidenceInput[] } | undefined
    if ('scope' in c || 'inputs' in c) {
      const scope = field(c.scope, '单项检查及依赖范围', 800, true)
      check(
        Array.isArray(c.inputs) && c.inputs.length > 0 && c.inputs.length <= 32,
        '每项请列出 1–32 个相关输入、测试及关键依赖哈希',
      )
      const inputs = c.inputs
        .map(raw => {
          const input = object(raw, '相关输入')
          only(input, ['path', 'sha256'], '相关输入')
          const path = field(input.path, '仓库相对路径', 240, true)
          check(
            !(
              /[\\:*?"<>|]/.test(path) ||
              path.startsWith('/') ||
              path.split('/').some(x => !x || x === '.' || x === '..')
            ),
            '输入使用规范的仓库相对路径（斜线分隔）',
          )
          const sha256 = identity(input.sha256, '输入 SHA-256', /^[a-f0-9]{64}$/i)
          check(sha256, '缺少实际输入 SHA-256')
          return { path, sha256 }
        })
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      check(new Set(inputs.map(x => x.path.toLowerCase())).size === inputs.length, '相关输入路径不能重复')
      binding = { scope, inputs }
    }
    check(c.status === 'passed' || c.status === 'failed' || c.status === 'not_run', '测试状态无效')
    return {
      name: field(c.name, '测试名称', 160, true),
      status: c.status,
      result: field(c.result, '实际结果', 1000, true),
      ...(binding ?? {}),
    } as EvidenceCheck
  })
  check(new Set(checks.map(c => c.name)).size === checks.length, '测试名称需唯一')
  const hashes = new Map<string, string>()
  for (const c of checks)
    for (const input of c.inputs ?? []) {
      const key = input.path.toLowerCase()
      check(!hashes.has(key) || hashes.get(key) === input.sha256, '同一提交内同一路径输入哈希冲突')
      hashes.set(key, input.sha256)
    }
  return { commit, artifactHash, scope: field(e.scope, '变更或验证范围', 1800, true), checks }
}
export function verificationFields(
  value: unknown,
  prior: ReviewEvidence,
  approved: boolean,
  inherited: InheritedCheck[] = [],
) {
  const v = evidenceFields(value, '独立核验证据')
  check(
    v.commit === prior.commit && v.artifactHash === prior.artifactHash,
    '核验证据与送审 commit/产物不一致',
    409,
    'evidence_stale',
  )
  const covered = prior.checks.filter(c => c.inputs)
  if (covered.length || inherited.length) {
    // Bound granular evidence opts into complete named coverage. Inherited entries must be separate.
    const pending = prior.checks.filter(c => !inherited.some(i => i.name === c.name))
    check(
      pending.every(c => v.checks.some(x => x.name === c.name && (!c.inputs || sameBinding(x, c)))),
      '逐项独立核验须覆盖全部未继承的检查及完全相同的相关输入',
      409,
      'evidence_coverage',
    )
    check(
      !v.checks.some(x => inherited.some(i => i.name === x.name)),
      '同一检查不能同时声明本轮新核验与继承',
      400,
      'evidence_coverage',
    )
    if (approved)
      check(
        pending.every(
          c => c.status === 'passed' || v.checks.some(x => x.name === c.name && x.status === 'passed'),
        ),
        '未受影响以外的检查必须当前复验通过',
      )
  }
  if (approved)
    check(
      v.checks.every(x => x.status === 'passed'),
      '技术通过要求独立验证项全部明确通过；测试阻断请退回',
    )
  return v
}
// Candidate suggestions are not approvals. The service compares explicit immutable
// input manifests; a current independent reviewer must actually inspect Git diff,
// dependency scope and hashes before accepting them. Missing/changed inputs fail closed.
export function sameBinding(a: EvidenceCheck, b: EvidenceCheck) {
  return !!(
    a.scope &&
    b.scope &&
    a.inputs?.length &&
    b.inputs?.length &&
    a.scope === b.scope &&
    JSON.stringify(a.inputs) === JSON.stringify(b.inputs)
  )
}
export function knownChangedInputs(prior: ReviewEvidence, current: ReviewEvidence): EvidenceChange[] {
  const old = new Map(
    prior.checks.flatMap(c => (c.inputs ?? []).map(i => [i.path.toLowerCase(), i] as const)),
  )
  const next = new Map(
    current.checks.flatMap(c => (c.inputs ?? []).map(i => [i.path.toLowerCase(), i] as const)),
  )
  return [...old]
    .flatMap(([key, b]) => {
      const a = next.get(key)
      return a && a.sha256 !== b.sha256 ? [{ path: a.path, before: b.sha256, after: a.sha256 }] : []
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}
function validInheritedSource(
  prior: Review,
  c: InheritedCheck,
  current: EvidenceCheck,
  specRevision: number,
): boolean {
  const chain = c.confirmations ?? []
  if (
    !chain.length ||
    chain.length >= 32 ||
    !prior.evidence ||
    !prior.decidedBy ||
    !prior.decidedAt ||
    c.verifiedBy !== prior.decidedBy ||
    c.artifactHash !== prior.evidence.artifactHash ||
    c.specRevision !== specRevision ||
    !sameBinding(c.check, current) ||
    c.check.status !== 'passed'
  )
    return false
  let previousRound = c.sourceRound,
    previousCommit = c.commit
  for (const item of chain) {
    if (
      item.by !== c.verifiedBy ||
      item.specRevision !== specRevision ||
      item.artifactHash !== c.artifactHash ||
      item.round <= previousRound ||
      item.fromRound < previousRound ||
      item.fromRound >= item.round ||
      item.fromCommit !== previousCommit ||
      !item.at
    )
      return false
    previousRound = item.round
    previousCommit = item.commit
  }
  const last = chain.at(-1)!
  return (
    (last.round === prior.round || (!!prior.reusedFromRound && last.round < prior.round)) &&
    last.commit === prior.evidence.commit &&
    last.by === prior.decidedBy &&
    last.at === prior.decidedAt &&
    c.confirmedBy === last.by &&
    c.confirmedAt === last.at
  )
}
export function selectiveCandidates(
  task: Task,
  prior: Review | undefined,
  current: ReviewEvidence | undefined,
  owner: string,
  to: string | null,
  entry: string | undefined,
): InheritedCheck[] {
  if (
    !task.workflow ||
    !prior?.evidence ||
    !prior.verification ||
    !current ||
    !to ||
    prior.mode !== 'independent' ||
    prior.by !== owner ||
    prior.to !== to ||
    prior.decidedBy !== to ||
    !prior.decidedAt ||
    prior.evidenceRevision !== task.workflow.specRevision ||
    prior.experienceEntry !== entry ||
    !prior.evidence.commit ||
    !current.commit ||
    !prior.evidence.artifactHash ||
    prior.evidence.artifactHash !== current.artifactHash ||
    prior.evidence.scope !== current.scope
  )
    return []
  const blockers = prior.findings ?? []
  const experienceBlockers =
    task.experienceReview?.decision === 'changes' ? (task.experienceReview.findings ?? []) : []
  if (
    prior.decision !== 'changes' &&
    !(prior.decision === 'approved' && task.experienceReview?.decision === 'changes')
  )
    return []
  if ([...blockers, ...experienceBlockers].some(f => f.category === 'product_blocker')) return []
  const possible: InheritedCheck[] = []
  for (const c of current.checks) {
    if (c.status !== 'passed' || !c.inputs || !c.scope) continue
    const submitted = prior.evidence.checks.find(x => x.name === c.name && x.status === 'passed')
    if (!submitted || !sameBinding(submitted, c)) continue
    const verified = prior.verification.checks.find(x => x.name === c.name && x.status === 'passed')
    const inherited = prior.inheritedChecks?.find(x => x.name === c.name)
    const base = {
      baseRound: prior.round,
      baseCommit: prior.evidence.commit,
      specRevision: task.workflow.specRevision,
    }
    if (verified && sameBinding(verified, c)) {
      possible.push({
        name: c.name,
        sourceRound: prior.verificationSourceRound ?? prior.round,
        verifiedBy: prior.decidedBy,
        verifiedAt: prior.decidedAt,
        commit: prior.evidence.commit,
        artifactHash: prior.evidence.artifactHash,
        check: verified,
        ...base,
        confirmations: [],
      })
    } else if (inherited && validInheritedSource(prior, inherited, c, task.workflow.specRevision)) {
      // Carry only authenticated source and prior confirmation chain. A pending candidate is not a new confirmation.
      possible.push({
        name: c.name,
        sourceRound: inherited.sourceRound,
        verifiedBy: inherited.verifiedBy,
        verifiedAt: inherited.verifiedAt,
        commit: inherited.commit,
        artifactHash: inherited.artifactHash,
        check: inherited.check,
        ...base,
        confirmations: inherited.confirmations,
      })
    }
  }
  // A full identical round is handled via explicit reuseEvidence (experience only).
  // At least one fresh item must be independently verified in a selective round.
  return possible.length < current.checks.length && knownChangedInputs(prior.evidence, current).length <= 64
    ? possible
    : []
}
export function confirmInherited(body: Input, review: Review, actor: Actor, now: number): InheritedCheck[] {
  if (body.inheritChecks === undefined) return []
  check(
    Array.isArray(body.inheritChecks) && body.inheritChecks.length > 0 && body.inheritChecks.length <= 12,
    '请选择要继承的具体检查',
  )
  const names = body.inheritChecks.map(x => field(x, '继承检查名', 160, true))
  check(new Set(names).size === names.length, '继承检查不可重复')
  check(
    actor.id === review.to && actor.id !== review.by && review.mode === 'independent',
    '仅当轮指定独立审核者可确认复用',
    403,
    'not_reviewer',
  )
  const changeReview = field(body.changeReview, '本轮实际 diff、输入哈希及影响范围核对结论', 1800, true)
  check(
    typeof body.confirmInputs === 'boolean' && body.confirmInputs === true,
    '须明确确认已核对本轮与旧轮提交差异、产品和每项输入哈希',
  )
  check(
    Array.isArray(body.changes) && body.changes.length <= 64,
    '请提交实际逐文件差异清单；超过 64 项请扩大当前复验',
  )
  const changes = body.changes
    .map(raw => {
      const item = object(raw, '实际变更')
      only(item, ['path', 'before', 'after'], '实际变更')
      const path = field(item.path, '变更相对路径', 240, true)
      check(
        !(
          /[\\:*?"<>|]/.test(path) ||
          path.startsWith('/') ||
          path.split('/').some(x => !x || x === '.' || x === '..')
        ),
        '变更使用规范仓库相对路径',
      )
      const before = identity(item.before, '旧 SHA-256', /^[a-f0-9]{64}$/i),
        after = identity(item.after, '新 SHA-256', /^[a-f0-9]{64}$/i)
      check((before || after) && before !== after, '变更的旧/新输入哈希应不同；新增/删除一端留空')
      return { path, before, after }
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  check(new Set(changes.map(c => c.path.toLowerCase())).size === changes.length, '变更路径不可重复')
  check(
    (review.reuseExpectedChanges ?? []).every(expected =>
      changes.some(
        c =>
          c.path.toLowerCase() === expected.path.toLowerCase() &&
          c.before === expected.before &&
          c.after === expected.after,
      ),
    ),
    '差异清单缺少已知变化的检查输入或旧/新哈希不符',
    409,
    'evidence_stale',
  )
  return names.map(name => {
    const candidate = review.reuseCandidates?.find(i => i.name === name)
    check(
      candidate && candidate.verifiedBy === actor.id,
      '旧检查证据不可继承或不匹配当轮独立身份',
      409,
      'evidence_stale',
    )
    check(
      candidate.baseRound === review.round - 1 &&
        !!candidate.baseCommit &&
        (candidate.baseCommit === review.evidence?.commit ? changes.length === 0 : changes.length > 0),
      '变化的提交须有实际逐文件差异清单',
      409,
      'evidence_stale',
    )
    check(
      !changes.some(d => candidate.check.inputs?.some(i => i.path.toLowerCase() === d.path.toLowerCase())),
      '变更触及旧检查依赖；须本轮重新复验',
      409,
      'evidence_stale',
    )
    // For changed files declared as current/previous check inputs, verify the diff manifest agrees.
    for (const d of changes)
      for (const c of review.evidence?.checks ?? []) {
        const found = c.inputs?.find(i => i.path.toLowerCase() === d.path.toLowerCase())
        if (found) check(found.sha256 === d.after, '变更清单与当前检查输入不一致', 409, 'evidence_stale')
      }
    check(
      !!candidate.specRevision &&
        candidate.specRevision === review.evidenceRevision &&
        review.evidence &&
        candidate.baseRound &&
        candidate.baseCommit,
      '复用链基线或规格已失效',
      409,
      'evidence_stale',
    )
    const confirmation: InheritanceConfirmation = {
      round: review.round,
      fromRound: candidate.baseRound,
      fromCommit: candidate.baseCommit,
      commit: review.evidence.commit,
      artifactHash: review.evidence.artifactHash,
      by: actor.id,
      at: now,
      specRevision: candidate.specRevision!,
    }
    return {
      ...candidate,
      confirmations: [...(candidate.confirmations ?? []), confirmation],
      confirmedBy: actor.id,
      confirmedAt: now,
      changeReview,
      changes,
    }
  })
}
export function findingFields(value: unknown, approved: boolean): ReviewFinding[] {
  if (value === undefined && approved) return []
  check(
    Array.isArray(value) && value.length <= 12 && (approved || value.length > 0),
    '请填写 1–12 项审核问题（通过时可仅写一般建议）',
  )
  const findings = value.map(raw => {
    const f = object(raw, '审核问题')
    only(f, ['key', 'category', 'note'], '审核问题')
    const key = field(f.key, '稳定问题标识', 64, true).toLowerCase()
    check(/^[a-z0-9][a-z0-9._-]{0,63}$/.test(key), '问题标识使用小写字母、数字、点、下划线或短横线')
    check(
      f.category === 'product_blocker' || f.category === 'test_blocker' || f.category === 'suggestion',
      '审核问题分类无效',
    )
    return { key, category: f.category, note: field(f.note, '具体问题', 1200, true) } as ReviewFinding
  })
  check(new Set(findings.map(f => f.key)).size === findings.length, '同一审核轮次问题标识需唯一')
  check(
    approved
      ? findings.every(f => f.category === 'suggestion')
      : findings.some(f => f.category !== 'suggestion'),
    approved ? '存在阻断项，不能通过审核' : '退回至少需要一个产品或测试阻断项',
  )
  return findings
}
export function workflowFields(
  body: Input,
  me: Actor,
  actors: Actor[],
  taskAccountId: string,
  plan: ReviewPlan | undefined,
  target: string | null,
  previous?: Task,
): ReviewWorkflow | undefined {
  const old = previous?.workflow
  let workflow = old
  if ('workflow' in body) {
    const w = object(body.workflow, '审核流程')
    only(w, ['structured', 'experience'], '审核流程')
    check(w.structured === true, '新版审核流程须明确启用结构化证据')
    let experience: ReviewWorkflow['experience']
    if (w.experience !== undefined && w.experience !== null) {
      const e = object(w.experience, '体验审核')
      only(e, ['method', 'to'], '体验审核')
      check(e.method === 'preview' || e.method === 'hands_on', '选择网页预览或实机体验')
      const to = field(e.to, '体验审核人', 32, true).toLowerCase()
      const recipient = actors.find(
        a => a.id === to && a.active && accountManager(a) && accountOf(a) === taskAccountId,
      )
      check(recipient, '体验审核必须指定所属账户内的管理员/用户', 403, 'experience_reviewer')
      experience = { method: e.method, to }
    }
    if (old && JSON.stringify(old.experience ?? null) !== JSON.stringify(experience ?? null))
      check(
        previous && taskManager(previous, me),
        '已有体验审核安排仅所属账户管理员可调整',
        403,
        'experience_reviewer',
      )
    workflow = {
      structured: true,
      specRevision: old?.specRevision ?? 1,
      ...(experience ? { experience } : {}),
    }
  }
  if (workflow?.experience) {
    check(plan?.mode !== 'self', '体验审核任务须独立技术复核')
    check(
      workflow.experience.to !== target &&
        workflow.experience.to !== previous?.owner &&
        workflow.experience.to !== plan?.to,
      '执行人、技术审核人、体验审核人必须分开',
    )
  }
  return workflow
}
export function updateSpecRevision(prior: Task, next: Task) {
  if (!next.workflow) return
  const keys = [
    'title',
    'project',
    'goal',
    'constraints',
    'acceptance',
    'fullPrompt',
    'legacyBrief',
    'brief',
    'reviewPlan',
    'target',
    'executionPlan',
  ] as const
  const a = keys.map(k => prior[k]),
    b = keys.map(k => next[k])
  if (
    JSON.stringify(a) !== JSON.stringify(b) ||
    JSON.stringify(prior.workflow?.experience) !== JSON.stringify(next.workflow.experience)
  )
    next.workflow = { ...next.workflow, specRevision: (prior.workflow?.specRevision ?? 0) + 1 }
}
export function experienceEntry(value: unknown, method: ExperienceMethod) {
  const entry = field(value, method === 'preview' ? '体验预览入口' : '实机体验步骤', 1800, true)
  if (method === 'preview') {
    let url: URL
    try {
      url = new URL(entry)
    } catch {
      check(false, '请提供可打开的完整体验预览 URL')
    }
    check(
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) &&
        !url.username &&
        !url.password,
      '预览使用 HTTPS 或本机 HTTP；不得含登录凭据',
    )
  }
  return entry
}
export function sameEvidence(a: ReviewEvidence | undefined, b: ReviewEvidence | undefined) {
  return !!a && !!b && JSON.stringify(a) === JSON.stringify(b)
}
export function returned(
  task: Task,
  phase: ReviewPhase,
  round: number,
  findings: ReviewFinding[],
  now: number,
) {
  const prior = task.reviewIssues ?? []
  const issues = [...prior]
  let diagnostic = false
  for (const f of findings.filter(x => x.category !== 'suggestion')) {
    const index = issues.findIndex(x => x.key === f.key)
    const count = (index < 0 ? 0 : issues[index].count) + 1
    const issue = { ...f, count, lastRound: round, phase }
    if (index < 0) issues.push(issue)
    else issues[index] = issue
    if (count >= 2) diagnostic = true
  }
  check(issues.length <= 64, '问题记录过多，请协调拆分工单')
  if (findings.length) task.reviewIssues = issues
  if (task.owner)
    task.reviewContinuation = {
      round,
      phase,
      owner: task.owner,
      returnVersion: task.version,
      createdAt: now,
      state: 'pending',
      diagnostic,
    }
}
export function currentReviewPhase(t: Task): ReviewPhase {
  return t.reviewPhase === 'experience' ? 'experience' : 'technical'
}
export function currentReviewer(t: Task): string | null {
  return t.stage === 'review'
    ? currentReviewPhase(t) === 'experience'
      ? (t.experienceReview?.to ?? null)
      : (t.review?.to ?? null)
    : null
}
export function canReviewExperience(t: Task, id: string) {
  return (
    t.stage === 'review' &&
    !t.archived &&
    currentReviewPhase(t) === 'experience' &&
    t.experienceReview?.to === id &&
    !t.experienceReview.decision &&
    t.review?.decision === 'approved' &&
    id !== t.owner
  )
}
export function autoContinuation(t: Task, now: number) {
  const g = t.continuationGrant,
    c = t.reviewContinuation
  return !!(
    g &&
    c &&
    t.executionPlan?.mode !== 'interactive' &&
    t.stage === 'active' &&
    !t.archived &&
    taskAccount(t) === homeAccount &&
    taskVisibility(t) === 'private' &&
    g.by === 'admin' &&
    g.owner === t.owner &&
    c.owner === t.owner &&
    g.expiresAt > now &&
    g.remaining > 0 &&
    c.state === 'pending' &&
    !c.diagnostic
  )
}
