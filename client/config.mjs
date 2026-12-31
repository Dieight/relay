import { createHash } from 'node:crypto'
import { join } from 'node:path'

export function relayOrigin(value = process.env.RELAY_ORIGIN ?? 'https://relay.example.invalid') {
  const u = new URL(value)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
  if (
    u.username ||
    u.password ||
    u.pathname !== '/' ||
    u.search ||
    u.hash ||
    !(u.protocol === 'https:' || (loopback && u.protocol === 'http:'))
  )
    throw Error('RELAY_ORIGIN must be a plain HTTPS origin (HTTP only on loopback)')
  return u.origin
}

/** Separate local credentials, session bindings and receivers for every explicit instance. */
export function instancePath(kind, env = process.env) {
  const origin = relayOrigin(env.RELAY_ORIGIN)
  const key = createHash('sha256').update(origin).digest('hex').slice(0, 24)
  return join(env.LOCALAPPDATA ?? '', 'RelayWorkspace', 'instances', key, kind)
}
