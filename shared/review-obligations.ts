import { check, field, taskManager, type Actor, type Input, type Review, type Task } from './model.ts'
import type { EvidenceCheck, ReviewEvidence } from './review-workflow.ts'

export type ReviewObligation = {
  id: string
  name: string
  sourceRound: number
  sourceBy: string
  source: 'submission' | 'verification'
  check: EvidenceCheck
  evidenceScope: string
  commit: string
  artifactHash: string
}
export type ScopeGrant = {
  id: string
  replacement: string
  reason: string
  by: string
  at: number
  specRevision: number
}
export type ObligationResolution = {
  obligation: ReviewObligation
  kind: 'verified' | 'scope_change'
  round: number
  by: string
  at: number
  commit: string
  artifactHash: string
  check?: EvidenceCheck
  authorization?: ScopeGrant
  reason?: string
}
const paths = (c: EvidenceCheck) => (c.inputs ?? []).map(i => i.path.toLowerCase()).sort()
const sameScope = (a: EvidenceCheck, b: EvidenceCheck) =>
  a.name === b.name && a.scope === b.scope && JSON.stringify(paths(a)) === JSON.stringify(paths(b))
function addFailures(
  old: ReviewObligation[],
  e: ReviewEvidence | undefined,
  round: number,
  by: string,
  source: ReviewObligation['source'],
) {
  const next = [...old]
  if (e)
    for (const [index, c] of e.checks.entries()) {
      if (
        c.status === 'passed' ||
        next.some(o => sameScope(o.check, c) && (c.scope || o.evidenceScope === e.scope))
      )
        continue
      next.push({
        id: round + ':' + source + ':' + index,
        name: c.name,
        sourceRound: round,
        sourceBy: by,
        source,
        check: c,
        evidenceScope: e.scope,
        commit: e.commit,
        artifactHash: e.artifactHash,
      })
    }
  check(next.length <= 64, '未完成验收义务超过64项，请实际逐项复验或协调拆分', 409, 'obligations_capacity')
  return next
}
export function unresolvedObligations(task: Task): ReviewObligation[] {
  if (!task.workflow) return []
  if (task.reviewObligations !== undefined) return task.reviewObligations
  const r = task.review
  if (r?.decision !== 'changes') return []
  // Defensive migration for any older structured task whose current review was rejected.
  return addFailures(
    addFailures([], r.evidence, r.round, r.by, 'submission'),
    r.verification,
    r.round,
    r.decidedBy ?? r.by,
    'verification',
  )
}
export function submissionObligations(
  task: Task,
  evidence: ReviewEvidence | undefined,
  round: number,
  by: string,
) {
  return addFailures(unresolvedObligations(task), evidence, round, by, 'submission')
}
export function authorizeObligationScope(task: Task, body: Input, me: Actor, now: number) {
  check(
    task.workflow && taskManager(task, me),
    '仅所属账户用户/管理员可明确授权改变验收义务',
    403,
    'scope_authority',
  )
  check(
    ['active', 'blocked', 'ready', 'handoff'].includes(task.stage),
    '请先退回，再明确调整验收范围',
    409,
    'wrong_stage',
  )
  const pending = unresolvedObligations(task)
  const id = field(body.obligationId, '验收义务编号', 100, true)
  check(
    pending.some(o => o.id === id),
    '该验收义务已处理或不存在，请刷新',
    409,
    'obligation_stale',
  )
  check(typeof body.enabled === 'boolean', '请明确授权或撤销')
  const grants = (task.reviewScopeGrants ?? []).filter(g => g.id !== id)
  task.reviewObligations = pending
  if (body.enabled) {
    check('replacement' in body, '请明确填写替换检查名称；确认废弃时显式传空字符串')
    const replacement = field(body.replacement, '替换检查名称', 160)
    const reason = field(body.scopeReason, '用户批准的范围变更原因及新验收条件', 1800, true)
    check(body.confirmScope === true, '需明确确认该验收范围的授权，且仍由独立审核人核对')
    grants.push({ id, replacement, reason, by: me.id, at: now, specRevision: task.workflow.specRevision })
  }
  task.reviewScopeGrants = grants
  task.note = body.enabled
    ? '已授权验收义务 ' + id + ' 的范围调整，待独立审核确认（义务仍保留）'
    : '已撤销验收义务 ' + id + ' 的范围调整授权（义务仍保留）'
}
function verifiesOriginal(o: ReviewObligation, c: EvidenceCheck, review: Review, v: ReviewEvidence) {
  if (c.name !== o.name || c.status !== 'passed') return false
  if (o.check.scope) {
    const included = new Set(paths(c))
    return c.scope === o.check.scope && paths(o.check).every(p => included.has(p))
  }
  // An unbound historical check cannot silently narrow its aggregate scope.
  return o.source === 'verification'
    ? v.scope === o.evidenceScope
    : review.evidence?.scope === o.evidenceScope || v.scope === o.evidenceScope
}
export function resolveObligations(
  task: Task,
  review: Review,
  v: ReviewEvidence,
  body: Input,
  me: Actor,
  approved: boolean,
  now: number,
) {
  const pending = addFailures(
    unresolvedObligations(task),
    review.evidence,
    review.round,
    review.by,
    'submission',
  )
  const grants = (task.reviewScopeGrants ?? []).filter(g => g.specRevision === task.workflow?.specRevision)
  const explicit = new Map<string, string>()
  if (body.scopeResolutions !== undefined) {
    check(Array.isArray(body.scopeResolutions) && body.scopeResolutions.length <= 12, '验收范围确认最多12项')
    check(
      review.mode !== 'self' && review.by !== me.id && task.owner !== me.id,
      '范围变化须独立审核，不得自审',
      403,
      'scope_authority',
    )
    for (const raw of body.scopeResolutions) {
      check(raw && typeof raw === 'object' && !Array.isArray(raw), '验收范围确认字段无效')
      const item = raw as Input
      check(
        Object.keys(item).every(k => ['id', 'reason'].includes(k)),
        '验收范围确认包含无效字段',
      )
      const id = field(item.id, '验收义务编号', 100, true),
        reason = field(item.reason, '本轮独立核对范围调整证据', 1800, true)
      check(
        !explicit.has(id) && pending.some(o => o.id === id),
        '验收义务不存在或重复',
        409,
        'obligation_stale',
      )
      explicit.set(id, reason)
    }
  }
  const resolved: ObligationResolution[] = [],
    remaining: ReviewObligation[] = []
  for (const obligation of pending) {
    const base = {
      obligation,
      round: review.round,
      by: me.id,
      at: now,
      commit: v.commit,
      artifactHash: v.artifactHash,
    }
    if (explicit.has(obligation.id)) {
      const authorization = grants.find(g => g.id === obligation.id)
      check(authorization, '缺少所属用户的当前范围授权；旧验收义务不得废弃', 403, 'scope_authority')
      const replacement = authorization.replacement
        ? v.checks.find(c => c.name === authorization.replacement && c.status === 'passed')
        : undefined
      check(
        !authorization.replacement || replacement,
        '替换检查必须本轮实际独立核验通过，不得以继承代替',
        409,
        'obligation_unresolved',
      )
      resolved.push({
        ...base,
        kind: 'scope_change',
        authorization,
        reason: explicit.get(obligation.id),
        ...(replacement ? { check: replacement } : {}),
      })
      continue
    }
    const fresh = v.checks.find(c => verifiesOriginal(obligation, c, review, v))
    if (fresh) resolved.push({ ...base, kind: 'verified', check: fresh })
    else remaining.push(obligation)
  }
  const next = addFailures(remaining, v, review.round, me.id, 'verification')
  check(
    !approved || next.length === 0,
    '还有未解决验收义务：' +
      next.map(o => o.name + '（' + o.id + '）').join('、') +
      '；请实际复验原范围，或由用户授权后独立确认替换/废弃。',
    409,
    'obligation_unresolved',
  )
  task.reviewObligations = next
  task.reviewScopeGrants = (task.reviewScopeGrants ?? []).filter(
    g => next.some(o => o.id === g.id) && g.specRevision === task.workflow?.specRevision,
  )
  return resolved
}
