import type { Reference } from './review-context.ts'
import type { Visibility } from './model.ts'

export type InboxReason =
  'mention' | 'reply' | 'participant' | 'follow' | 'technical_review' | 'experience_review' | 'review_return'
export interface DiscussionMessage {
  id: number
  taskId: number
  author: string
  createdAt: number
  text: string
  candidate?: Reference
  replyTo: number | null
  mentions: string[]
  visibility: Visibility
  system?: {
    kind: 'technical_review' | 'experience_review' | 'review_return'
    round: number
    phase: 'technical' | 'experience'
  }
}
export interface DiscussionPage {
  messages: DiscussionMessage[]
  before: number | null
  following: boolean
}
export interface InboxEntry {
  message: DiscussionMessage
  taskId: number
  title: string
  reason: InboxReason
  readAt: number | null
}
export interface InboxPage {
  items: InboxEntry[]
  before: number | null
  /** Total unread notifications in the authorized inbox. */
  unread: number
  /** Unread in the selected task scope; independent of cursor/read filter. */
  scopeUnread?: number
}

export const inboxReasonLabels: Record<InboxReason, string> = {
  mention: '@提及',
  reply: '回复',
  participant: '相关工单',
  follow: '关注的工单',
  technical_review: '待技术审核',
  experience_review: '待体验审核',
  review_return: '审核退回 · 待接续',
}

// Match handles, not ordinary email local parts; case-insensitive, unique in appearance order.
// Plain message text remains immutable and is rendered as text.
export function mentionedIds(text: string) {
  const ids: string[] = []
  for (const match of text.matchAll(
    /(?<![a-z0-9_.+\\-])@([a-z][a-z0-9_-]{1,31})(?![a-z0-9_/-]|\.[a-z0-9])/gi,
  )) {
    const handle = match[1].toLowerCase()
    const id = handle === 'relay-home' ? 'admin' : handle
    if (!ids.includes(id)) ids.push(id)
  }
  return ids
}
