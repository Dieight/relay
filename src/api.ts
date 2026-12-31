import { Fault, type Activity, type Actor, type Board, type Input, type Task } from '../shared/model'
export type RequestApi = <T>(path: string, body?: Input, key?: string, actor?: string) => Promise<T>
export interface Session {
  request: RequestApi
  preview: boolean
  switchActor?: (id: string) => void
}
export type Snapshot = Board & { before: number | null }
export type TokenResult = { agent: Actor; token: string }
export type TaskResult = { task: Task; events: Activity[]; before: number | null; nextAction?: string }
export type TaskList = { tasks: Task[]; after: number | null }

export const request: RequestApi = async <T>(path: string, body?: Input, key?: string, actor?: string) => {
  const headers = new Headers({ Accept: 'application/json' })
  if (body !== undefined) headers.set('Content-Type', 'application/json')
  if (key) headers.set('Idempotency-Key', key)
  if (actor) headers.set('X-Relay-Actor', actor)
  let res: Response
  try {
    res = await fetch('/api/v1' + path, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(16000),
    })
  } catch {
    throw new Fault(0, 'network', '连接中断，请检查网络后重试')
  }
  const value = await res.json().catch(() => null)
  if (!res.ok || !value)
    throw new Fault(
      res.status,
      value?.error?.code || 'network',
      value?.error?.message || '连接失败，请稍后再试',
    )
  return value as T
}
export function describe(err: unknown) {
  return err instanceof Error ? err.message : '操作失败，请稍后重试'
}
export async function readTasks(api: RequestApi, query: string) {
  const items: Task[] = []
  let cursor = 0
  do {
    const page: TaskList = await api('/tasks?' + query + '&after=' + cursor)
    items.push(...page.tasks)
    cursor = page.after ?? 0
  } while (cursor)
  return items
}
export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const input = document.createElement('textarea')
    input.value = text
    document.body.append(input)
    input.select()
    const success = document.execCommand('copy')
    input.remove()
    if (!success) throw new Error('请手动复制')
  }
}
