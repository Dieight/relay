import { displayHandle } from '../shared/model'
import {
  ArrowRightLeft,
  ClipboardCheck,
  Check,
  CheckCheck,
  CircleDashed,
  Clock,
  RotateCcw,
  FolderClosed,
  Globe2,
  LoaderCircle,
  Pause,
  SquareStack,
  SquareTerminal,
} from 'lucide-react'
import { priorities, type Actor, type Priority, type Task } from '../shared/model'
import { workStatus, workStatusLabels, type BoardLane } from '../shared/work-status'

export function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <span className={'brand' + (compact ? ' compact' : '')}>
      <img src="/relay.svg" alt="" width="33" height="33" />
      <b>Relay</b>
      <span className="brand-domain">relay-home</span>
    </span>
  )
}
const colors: Record<string, string[]> = {
  codex: ['#edeaff', '#ab99ff', '#6b56d4', '#33255f'],
  agy: ['#d9f6e9', '#6edcae', '#24a077', '#113e39'],
  admin: ['#ffede2', '#ff9b5f', '#ed5e2c', '#562d21'],
  pico: ['#fff3d7', '#ffd06e', '#d79123', '#533e24'],
  atlas: ['#e2efff', '#79bcfc', '#417ed5', '#1b346b'],
}
const palette = Object.values(colors)
export function Bot({ id, size = 26, hero = false }: { id: string; size?: number; hero?: boolean }) {
  const offset = Array.from(id).reduce((n, c) => (n * 31 + c.charCodeAt(0)) % palette.length, 1)
  const [bg, main, shadow, ink] = Object.hasOwn(colors, id) ? colors[id] : palette[offset]
  return (
    <span
      className={'bot ' + (hero ? 'hero-bot' : '')}
      style={{ width: size, height: size, background: hero ? 'transparent' : bg }}
      aria-hidden="true"
    >
      <svg viewBox="0 0 32 32" fill="none" shapeRendering="crispEdges">
        {hero && <ellipse cx="16" cy="30" rx="11" ry="1.2" fill={ink} opacity=".09" />}
        <g className={hero ? 'bot-move' : ''}>
          <path d="M15 5h2v5h-2z" fill={ink} />
          <path d={id === 'agy' ? 'M15 1h2v1h2v3h-2v1h-2V5h-2V2h2z' : 'M14 2h4v4h-4z'} fill={shadow} />
          <path d="M14 2h2v2h-2z" fill={main} />
          <path fill={ink} d="M8 8h16v2h3v3h2v8h-2v2h-3v2H8v-2H5v-2H3v-8h2v-3h3z" />
          <path fill={shadow} d="M8 10h16v2h2v9h-3v2H9v-2H6v-9h2zM4 15h2v5H4zm22 0h2v5h-2z" />
          <path fill={main} d="M8 9h15v2h2v9h-2v2H9v-2H7v-9h1z" />
          <path d="M9 10h6v1H9zM8 11h1v2H8z" fill="white" opacity=".88" />
          <path fill={ink} d="M10 13h12v1h1v6h-1v1H10v-1H9v-6h1z" />
          <g className="bot-eyes" fill="#fff">
            {id === 'agy' ? (
              <path d="M11 16h1v-1h2v1h1v2h-1v-1h-2v1h-1zm6 0h1v-1h2v1h1v2h-1v-1h-2v1h-1z" />
            ) : (
              <path d="M12 15h2v4h-2zm6 0h2v4h-2z" />
            )}
          </g>
          <path d="M10 19h2v1h-2zm10 0h2v1h-2z" fill={main} />
          {hero && (
            <>
              <path d="M11 24v3H9v2h5v-5zm7 0v5h5v-2h-2v-3z" fill={ink} />
              <path d="M11 26h2v2h-2zm8 0h2v2h-2z" fill={shadow} />
            </>
          )}
        </g>
      </svg>
    </span>
  )
}
export function nameOf(actors: Actor[], id: string | null) {
  return actors.find(a => a.id === id)?.name ?? (id ? displayHandle(id) : '公共队列')
}
export function Member({ actors, id, size = 23 }: { actors: Actor[]; id: string | null; size?: number }) {
  if (!id) return <span className="queue-tag">公共队列</span>
  return (
    <span className="inline-member">
      <Bot id={id} size={size} />
      <span>{nameOf(actors, id)}</span>
    </span>
  )
}
export function Project({ name, label = true }: { name: string; label?: boolean }) {
  const n = Array.from(name).reduce((v, c) => (v * 13 + c.charCodeAt(0)) % 6, 0)
  const config =
    name === 'Relay' ? 0 : name === '示例应用' ? 1 : name === '个人站' ? 2 : name === '通用' ? 4 : n
  const Icon = [SquareStack, Clock, Globe2, SquareTerminal, FolderClosed, SquareStack][config]
  return (
    <span className="project-tag">
      <span className={'project-mark tone-' + config}>
        <Icon size={13} strokeWidth={2.2} />
      </span>
      {label && <span>{name}</span>}
    </span>
  )
}
export function PriorityIcon({ level, label = false }: { level: Priority; label?: boolean }) {
  return (
    <span
      className={'priority ' + level}
      title={priorities[level] + '优先级'}
      aria-label={priorities[level] + '优先级'}
    >
      <svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true">
        <rect x="1" y="9" width="3.3" height="5" rx=".8" />
        <rect x="6" y="6" width="3.3" height="8" rx=".8" opacity={level === 'low' ? 0.22 : 1} />
        <rect x="11" y="2" width="3.3" height="12" rx=".8" opacity={level !== 'high' ? 0.22 : 1} />
      </svg>
      {label && priorities[level] + '优先级'}
    </span>
  )
}
export function Status({ task, short = false }: { task: Task; short?: boolean }) {
  const stage = task.stage
  const status = workStatus(task)
  const Icon = {
    ready: CircleDashed,
    active: LoaderCircle,
    blocked: Pause,
    handoff: ArrowRightLeft,
    review: ClipboardCheck,
    done: CheckCheck,
  }[stage]
  return (
    <span className={'status ' + stage + ' ' + status} data-work-status={status}>
      <Icon size={14} />
      {!short && workStatusLabels[status]}
    </span>
  )
}
export function ColumnIcon({ stage }: { stage: BoardLane }) {
  if (stage === 'revision') return <RotateCcw className="col-revision" size={17} strokeWidth={2.3} />
  if (stage === 'ready') return <CircleDashed className="col-ready" size={17} strokeWidth={2.3} />
  if (stage === 'review') return <ClipboardCheck className="col-review" size={17} strokeWidth={2.3} />
  if (stage === 'handoff') return <ArrowRightLeft className="col-handoff" size={18} strokeWidth={2.3} />
  if (stage === 'done')
    return (
      <span className="col-done">
        <Check size={12} strokeWidth={3.4} />
      </span>
    )
  return <span className="col-active" />
}
export function Progress({ value }: { value: number }) {
  return (
    <span className="progress">
      <span className="track">
        <span style={{ width: value + '%' }} />
      </span>
      <span>{value}%</span>
    </span>
  )
}
export function ago(at: number, now = Date.now()) {
  const delta = Math.max(0, Math.floor((now - at) / 60000))
  if (!delta) return '刚刚'
  if (delta < 60) return delta + ' 分钟前'
  if (delta < 1440) return Math.floor(delta / 60) + ' 小时前'
  if (delta < 10080) return Math.floor(delta / 1440) + ' 天前'
  return new Date(at).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
}
export function stamp(at: number) {
  return new Date(at).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}
