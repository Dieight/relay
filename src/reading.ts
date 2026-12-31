import { hasSections, legacySections } from '../shared/description.ts'
import type { Task } from '../shared/model.ts'
import { revisionRound } from '../shared/work-status.ts'

export const chapters = {
  summary: '工单总结',
  plan: '任务方案',
  report: '交付报告',
  review: '验收结论',
  history: '进度与交接',
  discussion: '讨论与补充',
  wakes: '唤醒回执',
  guide: '会话使用说明',
}
export type Chapter = keyof typeof chapters
export type ReadingRoute = { id?: number; chapter?: Chapter }

export function readingHash(preview: boolean, id?: number, chapter?: Chapter) {
  return (preview ? '#demo/read' : '#read') + (id ? '-' + id : '') + (chapter ? '/' + chapter : '')
}

export function readRoute(hash: string, preview: boolean): ReadingRoute | null {
  const match = /^#(demo\/)?read(?:-([1-9]\d{0,14}))?(?:\/([a-z]+))?$/.exec(hash)
  if (!match || Boolean(match[1]) !== preview) return null
  const id = match[2] ? Number(match[2]) : undefined
  const chapter = match[3] as Chapter | undefined
  if (chapter && (!Object.hasOwn(chapters, chapter) || (!id && chapter !== 'guide'))) return null
  return { id, chapter }
}

export function firstChapter(task: Task): Chapter {
  if (task.stage === 'review' && task.review) return 'report'
  if (task.stage === 'done' && task.review?.decision) return 'review'
  if (task.stage === 'handoff' || task.stage === 'blocked') return 'history'
  const revision = revisionRound(task)
  if (task.stage === 'active' && revision && task.note === revision.feedback) return 'review'
  if (task.note) return 'history'
  return 'plan'
}

// Excerpts are attributed slices of the source. Don't infer deployment,
// completion or remaining work from an approval or from the task's goals.
export function excerpt(text: string, limit = 96) {
  const chars = Array.from(text.trim())
  const line = chars.indexOf('\n')
  const end = line >= 20 && line < limit ? line : limit
  return chars.length > end ? chars.slice(0, end).join('').trimEnd() + '…' : chars.join('')
}

export function planParts(task: Task) {
  const recorded = hasSections(task)
  const description = recorded ? task : legacySections(task.brief)
  const parts: { title: string; text: string; raw?: boolean }[] = description
    ? [
        { title: '目标', text: description.goal },
        { title: '边界条件', text: description.constraints },
        { title: '预期验收结果', text: description.acceptance },
      ]
    : [{ title: '任务描述', text: task.brief || '未填写描述。' }]
  if (task.fullPrompt) parts.push({ title: '原始提示词', text: task.fullPrompt, raw: true })
  const original = recorded ? task.legacyBrief : description ? task.brief : ''
  if (original) parts.push({ title: '旧版描述原文', text: original, raw: true })
  return parts
}

export const sizes = [20, 24, 28, 32, 36, 40, 44, 48, 56, 64]
export function readingSize(value: string | null, compact: boolean) {
  const size = Number(value)
  return sizes.includes(size) ? size : compact ? 32 : 40
}
