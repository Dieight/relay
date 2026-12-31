import { check, type Task, type Input } from './model.ts'

export type Reference = { commit?: string; artifactHash?: string }
export type ReportedCandidate = Reference & {
  messageId: number
  author: string
  source: 'owner_comment_text' | 'owner_comment_fields'
  formal: false
  stale?: boolean
  newerMessages?: number
  latestMessageId?: number
}
const commitId = /^(?:[\da-f]{40}|[\da-f]{64})$/i
const artifactId = /^[\da-f]{64}$/i

export function referenceFields(value: unknown): Reference {
  check(value !== null && typeof value === 'object' && !Array.isArray(value), '候选引用须为对象')
  const input = value as Input
  check(
    Object.keys(input).every(key => ['commit', 'artifactHash'].includes(key)),
    '候选引用字段无效',
  )
  const out: Reference = {}
  for (const key of ['commit', 'artifactHash'] as const) {
    if (!(key in input)) continue
    const v = input[key]
    check(
      typeof v === 'string' && (key === 'commit' ? commitId : artifactId).test(v),
      '请填写完整 commit 或 SHA-256',
    )
    out[key] = v.toLowerCase()
  }
  check(out.commit || out.artifactHash, '候选引用至少含一项完整标识')
  return out
}

// Hints only, never inputs to a state transition or formal evidence.
// Require a label right next to an entire identity. Ambiguous text cannot nominate a pair.
export function textReference(text: string): Reference | null {
  const ids = (re: RegExp) => [...new Set(Array.from(text.matchAll(re), m => m[1].toLowerCase()))]
  const commits = ids(
    /(?:\bcommit(?:\s+sha)?|(?:交付)?提交(?:至|号)?|候选|版本提交)\s*[:：=]?\s*[\x60(（]?([a-f0-9]{64}|[a-f0-9]{40})(?![a-f0-9])/gi,
  )
  const hashes = ids(/(?:\bsha[- ]?256|产物哈希)\s*[:：=]?\s*[\x60(（]?([a-f0-9]{64})(?![a-f0-9])/gi)
  if (commits.length > 1 || hashes.length > 1 || (!commits.length && !hashes.length)) return null
  return {
    ...(commits.length ? { commit: commits[0] } : {}),
    ...(hashes.length ? { artifactHash: hashes[0] } : {}),
  }
}

export function ownerCommentReference(text: string): Reference | null {
  // Free prose is only a navigation hint; an unrelated/old/rejected hash is not a new delivery.
  if (
    !/(?:新候选|本轮候选|当前候选|重新提交|重新送审|交付候选|本次交付|正式升版为|(?:^|[\s【（(])候选(?:[\s:：（(]|$)|\b(?:new candidate|candidate build|resubmitted|submitted for review)\b)/iu.test(
      text,
    )
  )
    return null
  return textReference(text)
}
export function compareReference(a: Reference | null | undefined, b: Reference) {
  const keys = (['commit', 'artifactHash'] as const).filter(k => b[k])
  if (keys.some(k => a?.[k] && a[k] !== b[k])) return 'different'
  return keys.length && keys.every(k => a?.[k] === b[k]) ? 'same' : 'unconfirmed'
}

export function formalReview(t: Task) {
  const r = t.review
  if (!r) return null
  const bound = r.evidence
  const hint = !t.workflow?.structured && !bound ? textReference(r.summary) : null
  return {
    round: r.round,
    phase: t.workflow?.structured ? (t.reviewPhase ?? 'technical') : 'legacy',
    technicalDecision: r.decision,
    experienceDecision: t.experienceReview?.round === r.round ? t.experienceReview.decision : null,
    by: r.by,
    to: r.to,
    ...(r.decidedBy ? { decidedBy: r.decidedBy } : {}),
    ...(bound
      ? {
          source: 'bound_evidence',
          ...(bound.commit ? { commit: bound.commit } : {}),
          ...(bound.artifactHash ? { artifactHash: bound.artifactHash } : {}),
        }
      : { ...(hint ?? {}), source: hint ? 'legacy_submission_text' : 'unbound' }),
  }
}

export function grantStatus(t: Task, now: number) {
  const g = t.continuationGrant
  if (!g) return { state: 'none' as const }
  const state = g.expiresAt <= now ? 'expired' : g.remaining <= 0 ? 'exhausted' : 'authorized'
  return { state, owner: g.owner, remaining: g.remaining, expiresAt: g.expiresAt }
}

export function messagePreview(text: string) {
  const points = Array.from(text.replace(/\s+/gu, ' ').trim())
  return points.length > 72 ? points.slice(0, 71).join('') + '…' : points.join('')
}
