/** Canonical description contract. The optional prompt is distinct from the three human-readable sections. */
export interface Sections {
  goal: string
  constraints: string
  acceptance: string
}
export const descriptionKeys = ['goal', 'constraints', 'acceptance'] as const
export const sectionLabels = { goal: '目标', constraints: '边界条件', acceptance: '验收结果' } as const
export const sectionLimit = 3000
export const promptLimit = 24000
export function hasSections(value: Partial<Sections>): value is Sections {
  return descriptionKeys.every(k => typeof value[k] === 'string' && value[k]!.trim().length > 0)
}
export function formatSections(value: Sections) {
  return descriptionKeys.map(k => sectionLabels[k] + '：' + value[k]).join('\n')
}

// Suggestions for a human-confirmed migration only. Skip ambiguous legacy prose, never split
// unlabeled text, infer a missing section, or copy a brief into the source-prompt field.
export function legacySections(brief: string): Sections | undefined {
  const text = brief.replace(/\r\n?/g, '\n').trim()
  const headings = [...text.matchAll(/^(目标|边界条件|验收结果)[：:][ \t]*/gm)]
  if (headings.length !== 3 || headings[0].index !== 0) return
  if (headings.some((h, i) => h[1] !== sectionLabels[descriptionKeys[i]])) return
  const parts = headings.map((h, i) => text.slice(h.index + h[0].length, headings[i + 1]?.index).trim())
  if (parts.some(s => !s || s.length > sectionLimit)) return
  return { goal: parts[0], constraints: parts[1], acceptance: parts[2] }
}
