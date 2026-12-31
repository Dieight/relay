import { accountOf, homeAccount, taskAccount, taskVisibility, type Actor, type Task } from './model.ts'

// Explicit opt-in. Neither a username on another account nor the dedicated
// reviewer or a public collaborator can register a receiver.
export const wakeAgents = ['codex', 'agy'] as const
export type WakeAgent = (typeof wakeAgents)[number]
export type WakeMode = 'ask' | 'takeover'
export const sessionModes = ['temporary', 'persistent', 'bound'] as const
export type SessionMode = (typeof sessionModes)[number]
export type SessionInfo = {
  mode: 'persistent' | 'bound'
  purpose: WakeMode
  sender?: string
  generation?: string
  expiresAt: number | null
}
export const sessionLabels: Record<SessionMode, string> = {
  temporary: '临时会话',
  persistent: '持久会话',
  bound: '已绑定会话',
}
export function isSessionMode(value: unknown): value is SessionMode {
  return value === 'temporary' || value === 'persistent' || value === 'bound'
}
export type WakeState = 'waiting' | 'queued' | 'running' | 'replied' | 'failed' | 'cancelled' | 'expired'
export interface Wake {
  id: number
  taskId: number
  version: number
  sender: string
  target: WakeAgent
  mode: WakeMode
  sessionMode?: SessionMode
  sessionEpoch?: string
  sessionFirst?: number
  text: string
  state: WakeState
  result: string
  createdAt: number
  updatedAt: number
  expiresAt: number
  claimVersion: number | null
  directedStart?: true
  continuation?: {
    returnVersion: number
    round: number
    phase: 'technical' | 'experience'
    grantExpiresAt: number
  }
}
export type GrantInfo = { from: string; to: WakeAgent; version: number; expiresAt: number }
export type TargetInfo = { id: WakeAgent; paired: boolean; online: boolean; sessions?: SessionInfo[] }
export type WakeList = {
  directedStart?: boolean
  sessionProtocol?: number
  continuationProtocol?: number
  continuationNeedsSession?: boolean
  continuationSessionReady?: boolean
  wakes: Wake[]
  targets: TargetInfo[]
  grant: GrantInfo | null
  before: number | null
}
export const wakeLabels: Record<WakeState, string> = {
  waiting: '待授权',
  queued: '待接收',
  running: '运行中',
  replied: '已回应',
  failed: '未成功',
  cancelled: '已取消',
  expired: '已过期',
}
export function isWakeAgent(value: unknown): value is WakeAgent {
  return value === 'codex' || value === 'agy'
}
export function wakeActor(actor: Actor) {
  return (
    actor.active &&
    accountOf(actor) === homeAccount &&
    (actor.role === 'admin' || (actor.role === 'agent' && isWakeAgent(actor.id)))
  )
}
export function wakeTask(task: Task) {
  return taskAccount(task) === homeAccount && taskVisibility(task) === 'private'
}
export function wakeOpen(task: Task) {
  return wakeTask(task) && !task.archived && ['ready', 'active', 'blocked', 'handoff'].includes(task.stage)
}
export function canTakeOver(task: Task, from: string, to: string) {
  return (
    wakeOpen(task) &&
    task.stage === 'handoff' &&
    task.target === to &&
    task.handoff?.to === to &&
    task.handoff.from === from &&
    isWakeAgent(from) &&
    isWakeAgent(to) &&
    from !== to
  )
}
export function canStartDirected(task: Task, from: string, to: string) {
  return (
    from === 'admin' &&
    wakeOpen(task) &&
    !task.owner &&
    isWakeAgent(to) &&
    task.target === to &&
    (task.stage === 'ready' ||
      (task.stage === 'handoff' && task.handoff?.from === from && task.handoff.to === to)) &&
    task.reviewPlan?.mode === 'independent' &&
    !!task.reviewPlan.to &&
    task.reviewPlan.to !== to &&
    task.workflow?.experience?.to !== to
  )
}
export function inFlight(state: WakeState) {
  return state === 'waiting' || state === 'queued' || state === 'running'
}
