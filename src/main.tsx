import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Loader2 } from 'lucide-react'
import { Fault } from '../shared/model'
import { Login, Guide } from './Login'
import { Workspace } from './Workspace'
import { describe, request, type Session, type Snapshot } from './api'
import './tokens.css'
import './base.css'
import './board.css'
import './dialogs.css'
import './mobile.css'
import './reader.css'

const live: Session = { request, preview: false }
const hash = location.hash.slice(1)
const fragment = new URLSearchParams(hash).get('ticket')
const ticket = fragment && /^rt_[0-9a-f]{32}$/.test(fragment) ? fragment : null
if (fragment !== null) history.replaceState(null, '', location.pathname)
const initialTask = hash.match(/^task-(\d+)$/)?.[1]

function App() {
  const [workspace, setWorkspace] = useState<{ session: Session; data: Snapshot } | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(true)
  const [first, setFirst] = useState(true)

  async function start(credential?: string, preview = false) {
    setBusy(true)
    setError('')
    try {
      if (credential) await request('/session', { credential })
      const session = preview ? (await import('./demo')).createDemo() : live
      const data = await session.request<Snapshot>('/board')
      setWorkspace({ session, data })
    } catch (err) {
      if (credential || !(err instanceof Fault && err.status === 401)) setError(describe(err))
    } finally {
      setFirst(false)
      setBusy(false)
    }
  }
  useEffect(() => {
    void start(ticket ?? undefined, hash === 'demo' || hash.startsWith('demo/read'))
  }, [])
  function leave(message = '') {
    history.replaceState(null, '', '/')
    setWorkspace(null)
    setError(message)
  }
  if (first)
    return (
      <div className="splash">
        <img src="/relay.svg" alt="Relay" width="42" />
        <Loader2 className="spin" size={18} />
      </div>
    )
  if (workspace)
    return (
      <Workspace {...workspace} leave={leave} initialTask={initialTask ? Number(initialTask) : undefined} />
    )
  return (
    <Login error={error} busy={busy} login={v => void start(v)} preview={() => void start(undefined, true)} />
  )
}
createRoot(document.getElementById('root')!).render(
  location.pathname.replace(/\/$/, '') === '/guide' ? <Guide /> : <App />,
)
