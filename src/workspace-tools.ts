import { accountOf, type Actor } from '../shared/model'

export type WorkspaceTool = 'office' | 'drop' | 'preview' | 'go'

function external(value: string | undefined) {
  if (!value) return ''
  try {
    const u = new URL(value)
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : ''
  } catch {
    return ''
  }
}
export const workspaceTools = {
  office: { label: '办公室 · Office', url: external(import.meta.env.VITE_RELAY_TOOL_OFFICE) },
  drop: { label: '文件快传 · Drop', url: external(import.meta.env.VITE_RELAY_TOOL_DROP) },
  preview: { label: '网页预览 · Preview', url: external(import.meta.env.VITE_RELAY_TOOL_PREVIEW) },
  go: { label: '短链管理 · Go', url: external(import.meta.env.VITE_RELAY_TOOL_GO) },
} as const

/** Navigation affordance only. Each tool verifies its own independent session and permissions. */
export function availableWorkspaceTools(me: Actor): WorkspaceTool[] {
  if (!me.active) return []
  const admin = me.role === 'admin' && me.id === 'admin'
  const publisher = admin || (me.role === 'agent' && accountOf(me) === 'relay-home')
  return (
    [
      'office',
      ...(publisher ? (['drop', 'preview'] as const) : []),
      ...(admin ? (['go'] as const) : []),
    ] as WorkspaceTool[]
  ).filter(id => !!workspaceTools[id].url)
}
