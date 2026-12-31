import { DurableObject } from 'cloudflare:workers'
import { accountOf, check, Fault, type Input } from '../shared/model.ts'
import { Store, type Query } from './store.ts'

interface Env {
  OWNER_HASH?: string
  RELAY_HOST?: string
  BOARD: DurableObjectNamespace<RelayBoard>
  ASSETS: Fetcher
}
const prefix = '/api/v1'
const cookieName = '__Host-relay'
const contentLimit = 48 * 1024
const apiHeaders = {
  'Cache-Control': 'private, no-store, max-age=0',
  'Content-Type': 'application/json; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Strict-Transport-Security': 'max-age=31536000',
}
function json(data: Input, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...apiHeaders, ...extra } })
}
function errorResponse(err: unknown) {
  if (err instanceof Fault) return json({ error: { code: err.code, message: err.message } }, err.status)
  return json({ error: { code: 'internal', message: '服务暂时不可用，请稍后重试' } }, 500)
}
function sessionCookie(value: string) {
  return `${cookieName}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${value ? 604800 : 0}`
}
function random(length: number) {
  return Array.from(crypto.getRandomValues(new Uint8Array(length)), v =>
    v.toString(16).padStart(2, '0'),
  ).join('')
}
async function hash(value: string) {
  if (!value) return ''
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(bytes), v => v.toString(16).padStart(2, '0')).join('')
}
async function payload(request: Request): Promise<Input> {
  if (request.method !== 'POST') return {}
  check(
    request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() === 'application/json',
    '请求需要 application/json',
    415,
    'content_type',
  )
  check(Number(request.headers.get('Content-Length')) <= contentLimit, '请求体太大', 413, 'size')
  const reader = request.body?.getReader()
  if (!reader) return {}
  const bytes = new Uint8Array(contentLimit)
  let count = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    check(count + value.length <= contentLimit, '请求体太大', 413, 'size')
    bytes.set(value, count)
    count += value.length
  }
  try {
    const parsed: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count)),
    )
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Input
  } catch {
    /* handled below */
  }
  throw new Fault(400, 'invalid_json', '请求需要有效的 JSON 对象')
}

export class RelayBoard extends DurableObject<Env> {
  private store: Store
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const query: Query = (sql, ...args) => ctx.storage.sql.exec(sql, ...args).toArray() as ReturnType<Query>
    this.store = new Store(query)
  }
  async fetch(request: Request) {
    try {
      const url = new URL(request.url)
      const path = url.pathname.slice(prefix.length)
      const { method } = request
      const origin = request.headers.get('Origin')
      const authorization = request.headers.get('Authorization')
      const exchange = method === 'POST' && path === '/session'
      const device = path.startsWith('/wake-device/')
      const live = path === '/live' || path === '/wake-device/live'
      const pairing = method === 'POST' && path === '/wake-pair'
      const noticePair = method === 'POST' && path === '/notice-pair'
      check(!origin || origin === url.origin, '仅支持同源请求', 403, 'origin')
      check(
        !((method !== 'GET' || live) && !authorization) || origin === url.origin,
        '缺少来源校验',
        403,
        'origin',
      )
      check(
        !live || (method === 'GET' && request.headers.get('Upgrade')?.toLowerCase() === 'websocket'),
        '需要 WebSocket 连接',
        400,
        'upgrade',
      )
      const body = await payload(request)
      const session =
        request.headers.get('Cookie')?.match(/(?:^|;\s*)__Host-relay=([a-f0-9]{64})(?:;|$)/)?.[1] ?? ''
      const bearer = authorization?.match(/^Bearer ([A-Za-z0-9_-]{12,128})$/i)?.[1] ?? ''
      const kind = exchange ? 'exchange' : authorization !== null ? 'bearer' : 'session'
      const credential =
        kind === 'exchange' && typeof body.credential === 'string'
          ? body.credential.trim()
          : kind === 'session'
            ? session
            : bearer
      check(credential.length <= 128, '凭据格式无效')
      const key = request.headers.get('Idempotency-Key') ?? ''
      const issueAgent =
        method === 'POST' &&
        (path === '/agents' ||
          path === '/accounts' ||
          /^\/(agents|accounts)\/[a-z0-9_-]+\/rotate$/.test(path))
      const ticket = method === 'POST' && path === '/tickets'
      const issued = noticePair
        ? 'rn_' + random(32)
        : pairing
          ? 'rw_' + random(32)
          : issueAgent
            ? 'rl_' + random(32)
            : ticket
              ? 'rt_' + random(16)
              : exchange
                ? random(32)
                : ''
      const [credentialHash, issuedHash, ip, fingerprint, priorSession] = await Promise.all([
        hash(credential),
        hash(issued),
        hash(request.headers.get('CF-Connecting-IP') || 'local'),
        hash(key ? JSON.stringify([method, path, body]) : ''),
        hash(exchange ? session : ''),
      ])
      const store = this.store
      const ownerHash = this.env.OWNER_HASH ?? ''
      check(/^[a-f0-9]{64}$/.test(ownerHash), '服务还未初始化', 503, 'setup')
      const now = Date.now()
      // Hashing lives outside the transaction. From authorization to commit there is no await.
      const deferred: { receipt?: { data: Input; text: string; message: Input } } = {}
      let changed = false
      let revokedTag = ''
      const response = this.ctx.storage.transactionSync(() => {
        if (kind !== 'session' && store.blocked(ip, now)) {
          return json({ error: { code: 'rate_limited', message: '请求过于频繁，请在一分钟后重试' } }, 429, {
            'Retry-After': '60',
          })
        }
        if (path.startsWith('/notice-device/')) {
          if (
            kind !== 'bearer' ||
            !/^rn_[a-f0-9]{64}$/.test(bearer) ||
            !store.notices.authorized(credentialHash, ownerHash)
          ) {
            store.fail(ip, now)
            return json({ error: { code: 'unauthorized', message: '通知配对已失效' } }, 401)
          }
          check(method === 'POST', '请使用 POST', 405, 'method')
          return json(store.notices.deliver(path, body, now))
        }
        if (device) {
          const receiver =
            kind === 'bearer' && /^rw_[a-f0-9]{64}$/.test(bearer) ? store.wake.receiver(credentialHash) : null
          if (!receiver) {
            store.fail(ip, now)
            return json({ error: { code: 'unauthorized', message: '接收端未配对或配对已撤销' } }, 401)
          }
          const { actor, revision } = receiver
          if (live) {
            const pair = new WebSocketPair()
            this.ctx.acceptWebSocket(pair[1], [actor.id, 'wake:' + actor.id])
            pair[1].serializeAttachment({
              actorId: actor.id,
              device: credentialHash,
              revision,
              expires: now + 86400000,
            })
            pair[1].send(String(revision))
            return new Response(null, { status: 101, webSocket: pair[0] })
          }
          changed = method === 'POST'
          return json(store.wake.deliver(path, method, body, actor, now))
        }
        const principal = store.authenticate(kind, credentialHash, ownerHash, now)
        if (!principal) {
          if (kind !== 'session') store.fail(ip, now)
          return json(
            {
              error: {
                code: 'unauthorized',
                message: exchange ? '登录码失效或密钥不正确，请重新获取' : '请先登录',
              },
            },
            401,
          )
        }
        const me = principal.actor
        // Tabs share a cookie. An old tab must not submit work as a newly signed-in member.
        const expected = request.headers.get('X-Relay-Actor')
        if (kind === 'session' && expected && expected !== me.id) {
          return json(
            { error: { code: 'identity_changed', message: '浏览器已切换身份，请刷新页面后继续' } },
            401,
          )
        }
        if (exchange) {
          if (priorSession) {
            store.logout(priorSession)
            revokedTag = 'session:' + priorSession
          }
          const expires = store.grant(principal, 'session', issuedHash, now)
          return json({ me, expires }, 200, { 'Set-Cookie': sessionCookie(issued) })
        }
        if (method === 'POST' && path === '/logout') {
          if (kind === 'session') {
            store.logout(credentialHash)
            revokedTag = 'session:' + credentialHash
          }
          return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('') })
        }
        if (noticePair || (method === 'POST' && path === '/notice-unpair')) {
          check(
            kind === 'bearer' && me.id === 'admin' && me.role === 'admin' && accountOf(me) === 'relay-home',
            '请由管理员在可信本机开启通知',
            403,
            'admin_only',
          )
          if (!noticePair) return json(store.notices.unpair())
          return json({
            ...store.notices.pair(issuedHash, ownerHash, body.replace === true),
            receiverKey: issued,
          })
        }
        if (pairing || (method === 'POST' && path === '/wake-unpair')) {
          check(
            kind === 'bearer' &&
              me.role === 'agent' &&
              accountOf(me) === 'relay-home' &&
              (me.id === 'codex' || me.id === 'agy'),
            '请使用本人的受支持 Agent 命令行配对',
            403,
            'bearer_only',
          )
          changed = true
          revokedTag = 'wake:' + me.id
          if (pairing)
            return json({
              ...store.wake.pair(me, issuedHash, now, body.replace === true),
              receiverKey: issued,
            })
          store.wake.revoke(me.id, now)
          return json({ actor: me.id, paired: false })
        }
        if (ticket) {
          check(kind === 'bearer', '仅命令行身份可签发登录码', 403, 'bearer_only')
          const expires = store.grant(principal, 'ticket', issuedHash, now)
          return json({ ticket: issued, expires })
        }
        if (live) {
          const pair = new WebSocketPair()
          this.ctx.acceptWebSocket(
            pair[1],
            kind === 'session'
              ? [me.id, 'account:' + accountOf(me), 'session:' + credentialHash]
              : [me.id, 'account:' + accountOf(me)],
          )
          const viewRevision = store.revision(me)
          pair[1].serializeAttachment({
            expires: principal.expires || now + 86400000,
            actorId: me.id,
            revision: viewRevision,
          })
          pair[1].send(String(viewRevision))
          return new Response(null, { status: 101, webSocket: pair[0] })
        }
        const result = store.run(
          { method, path, params: url.searchParams, body, key, fingerprint, issuedHash },
          me,
          now,
        )
        if (method === 'POST' && /^\/(agents|accounts)\/[a-z0-9_-]+\/(disable|rotate)$/.test(path)) {
          const [, group, id, action] = path.split('/')
          revokedTag = group === 'accounts' && action === 'disable' ? 'account:' + id : id
        }
        if (method === 'POST' && !result.replayed) changed = true
        if (issueAgent) result.token = issued
        if (Array.isArray(result.targets)) {
          for (const target of result.targets) {
            target.online =
              target.paired &&
              this.ctx
                .getWebSockets('wake:' + target.id)
                .some(s => s.readyState === 1 && s.deserializeAttachment()?.expires > now)
          }
        }
        if (
          method === 'POST' &&
          /^\/tasks\/[1-9]\d*\/messages$/.test(path) &&
          url.searchParams.get('view') === 'receipt'
        ) {
          const { id, taskId, replyTo, author, visibility, text, candidate } =
            result.message as import('../shared/discussion.ts').DiscussionMessage
          deferred.receipt = {
            data: {
              ok: true,
              notified: result.notified,
              replayed: result.replayed,
              markedReplyRead: result.markedReplyRead,
            },
            text,
            message: { id, taskId, replyTo, author, visibility, ...(candidate ? { candidate } : {}) },
          }
          return json({ ok: true })
        }
        return json(result)
      })
      if (revokedTag) {
        for (const socket of this.ctx.getWebSockets(revokedTag)) {
          try {
            if (socket.readyState === 1) {
              socket.send('signed-out')
              socket.close(4001, 'Signed out')
            }
          } catch {
            /* already disconnected */
          }
        }
      }
      if (changed) this.broadcast(now)
      if (deferred.receipt) {
        const { data, message, text } = deferred.receipt
        return json({
          ...data,
          message: { ...message, sha256: await hash(text), bytes: new TextEncoder().encode(text).length },
        })
      }
      return response
    } catch (err) {
      return errorResponse(err)
    }
  }
  private broadcast(now: number) {
    // Only audience-specific counters are sent: unrelated private mutations must not
    // notify other accounts. HTTP always revalidates authorization and visibility.
    for (const socket of this.ctx.getWebSockets()) {
      try {
        if (socket.readyState !== 1) continue
        const attachment = socket.deserializeAttachment()
        if (!attachment?.actorId) {
          socket.close(1012, 'Reconnect')
          continue
        }
        const actor = this.store.actor(attachment.actorId)
        if (attachment.expires <= now || !actor?.active) {
          socket.close(4001, 'Expired')
          continue
        }
        const revision = attachment.device
          ? this.store.wake.receiver(attachment.device)?.revision
          : this.store.revision(actor)
        if (revision === undefined) {
          socket.close(4001, 'Receiver unpaired')
          continue
        }
        if (revision !== attachment.revision) {
          socket.serializeAttachment({ ...attachment, revision })
          socket.send(String(revision))
        }
      } catch {
        /* a closing tab must never affect a committed mutation */
      }
    }
  }
  webSocketMessage(socket: WebSocket) {
    socket.close(1008, 'Read only')
  }
  webSocketClose(socket: WebSocket, code: number) {
    socket.close(code === 1000 ? 1000 : 1001)
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    const hostname = (env.RELAY_HOST ?? 'relay.example.invalid').toLowerCase()
    const production = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(hostname) && url.hostname === hostname
    if (!local && !production) return new Response('Not found', { status: 404 })
    if (production && url.protocol !== 'https:') {
      if (request.method !== 'GET') return json({ error: { code: 'https', message: '请使用 HTTPS' } }, 400)
      url.protocol = 'https:'
      return Response.redirect(url.toString(), 308)
    }
    if (url.pathname.startsWith('/api/')) {
      if (!url.pathname.startsWith(prefix + '/'))
        return json({ error: { code: 'not_found', message: '接口不存在' } }, 404)
      try {
        const stub = env.BOARD.get(env.BOARD.idFromName('relay-home'))
        return await stub.fetch(request)
      } catch {
        return errorResponse(null)
      }
    }
    const asset = await env.ASSETS.fetch(request)
    const result = new Response(asset.body, asset)
    // Browsers must decode the raw Markdown protocol as UTF-8, not a legacy charset.
    if (url.pathname === '/agents.md' && (asset.ok || asset.status === 304)) {
      result.headers.set('Content-Type', 'text/plain; charset=utf-8')
      result.headers.set('Cache-Control', 'no-cache')
    }
    result.headers.set(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self' ${local ? 'ws://127.0.0.1:* ws://localhost:*' : 'wss://' + hostname}; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'`,
    )
    result.headers.set('X-Content-Type-Options', 'nosniff')
    result.headers.set('X-Frame-Options', 'DENY')
    result.headers.set('Referrer-Policy', 'no-referrer')
    result.headers.set('Strict-Transport-Security', 'max-age=31536000')
    result.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
    result.headers.set('X-Robots-Tag', 'noindex, nofollow')
    if (asset.headers.get('Content-Type')?.includes('text/html'))
      result.headers.set('Cache-Control', 'no-cache')
    return result
  },
} satisfies ExportedHandler<Env>
