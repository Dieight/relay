import { createContext, useContext } from 'react'
import type { Action, Actor, Task } from '../shared/model'
import type { RequestApi, Snapshot, TokenResult } from './api'

export type Page = 'board' | 'mine' | 'handoffs' | 'reviews' | 'inbox' | 'activity' | 'members' | 'archive'
export const pages: Record<Page, string> = {
  board: '任务看板',
  mine: '我的任务',
  handoffs: '待交接',
  reviews: '等我审核',
  inbox: '消息收件箱',
  activity: '活动记录',
  members: '成员与接入',
  archive: '已归档',
}
export type Panel =
  | { kind: 'task'; action: 'create'; project?: string; to?: string }
  | { kind: 'task'; action: Exclude<Action, 'create'>; task: Task; origin?: 'reader' }
  | { kind: 'agent'; action: 'create' | 'disable' | 'rotate'; actor?: Actor; account?: boolean }
  | { kind: 'token'; result: TokenResult }
  | { kind: 'help' }
  | { kind: 'logout' }
export type Sync = 'online' | 'offline' | 'refresh' | 'preview'
export type Hub = {
  board: Snapshot
  preview: boolean
  request: RequestApi
  refresh: (force?: boolean) => Promise<void>
  notify: (text: string) => void
  panel: (panel: Panel | null) => void
  view: (id: number | null) => void
  leaveReading: (id: number | null) => void
  navigate: (page: Page, project?: string, actor?: string) => void
  logout: () => Promise<void>
}
export const HubContext = createContext<Hub | null>(null)
export const useHub = () => useContext(HubContext)!
