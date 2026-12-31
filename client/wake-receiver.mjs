import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'

import { relayOrigin } from './config.mjs'

export const endpoint = relayOrigin() + '/api/v1/wake-device'
export function deviceApi(key) {
  if (!/^rw_[a-f0-9]{64}$/.test(key)) throw Error('接收凭据无效')
  return async (path, body) => {
    if (!/^\/(?:next(?:-v2)?|session(?:\/[1-9]\d{0,14})?|\d+\/(?:start|finish|material))$/.test(path))
      throw Error('接收端不支持该操作')
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await fetch(endpoint + path, {
          method: body ? 'POST' : 'GET',
          redirect: 'error',
          headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(14000),
        })
        const data = await r.json()
        if (!r.ok)
          throw Object.assign(Error('HTTP ' + r.status), { code: data.error?.code, status: r.status })
        return data
      } catch (err) {
        if ((err.status && err.status < 500) || attempt >= 2) {
          if (attempt > 0) err.uncertain = true
          throw err
        }
        await delay(450 * (attempt + 1))
      }
    }
  }
}
const interrupted = '本机接收端在运行时中断，未自动重做。请检查本地结果。'
const rejected = '服务端拒绝了回执正文，已停止重发原文。请核对本地结果。'
// Only a job ID, opaque run ID, and encrypted fallback/result receipt survive
// an interruption. Never re-execute a model to recover an unacknowledged reply.
export class Delivery {
  constructor({
    actor,
    call,
    read,
    write,
    clear,
    invoke,
    report,
    continuationProtocol = 0,
    compactProtocol = 0,
    clearMaterial,
  }) {
    Object.assign(this, {
      actor,
      call,
      read,
      write,
      clear,
      invoke,
      report,
      continuationProtocol,
      compactProtocol,
      clearMaterial,
    })
    this.stopped = false
    this.recheck = false
  }
  stop() {
    this.stopped = true
    this.current?.abort.abort()
  }
  async next() {
    if (this.continuationProtocol === 1) {
      try {
        return await this.call('/next-v2', {
          reviewProtocol: 1,
          ...(this.compactProtocol === 1 ? { compactProtocol: 1 } : {}),
        })
      } catch (e) {
        if (e.status !== 404) throw e
      }
    }
    return this.call('/next')
  }
  async signal() {
    if (this.stopped) return
    this.recheck = true
    if (this.current) {
      const running = this.current
      const remote = await this.next()
      if (remote.actor !== this.actor || remote.running !== running.id) running.abort.abort()
    }
    if (!this.draining) {
      this.draining = this.pump().finally(() => {
        this.draining = null
      })
    }
    return this.draining
  }
  async flush() {
    const receipt = this.read()
    if (!receipt) return
    const { id, run } = receipt
    let { ok, result } = receipt
    if (receipt.cleanup) {
      try {
        this.clearMaterial(receipt.cleanup)
      } catch {
        result = interrupted + ' 本轮临时材料发生变化，请核对工作目录。'
      }
    }
    const notStarted = receipt.notStarted === true && !ok
    for (;;) {
      try {
        const data = await this.call('/' + id + '/finish', {
          run,
          ok,
          result,
          ...(notStarted ? { notStarted: true } : {}),
        })
        this.report({
          job: id,
          state: notStarted && ['cancelled', 'expired'].includes(data.state) ? 'invalidated' : data.state,
        })
        break
      } catch (e) {
        const invalid = (e.status === 400 && e.code === 'invalid') || [413, 422].includes(e.status)
        if (invalid && result !== rejected) {
          // Replace the durable copy first. Even a disconnect during this
          // second send must never put rejected content back in the queue.
          ok = false
          result = rejected
          this.write({ id, run, ok, result, ...(notStarted ? { notStarted: true } : {}) })
          continue
        }
        if (!invalid && ![404, 409].includes(e.status)) throw e
        this.report({ job: id, state: 'invalidated' })
        break
      }
    }
    this.clear()
  }
  async pump() {
    while (this.recheck && !this.stopped) {
      this.recheck = false
      await this.flush()
      const { next, actor, running, retryIn } = await this.next()
      if (actor !== this.actor) throw Object.assign(Error('目标不匹配'), { status: 403 })
      if (this.stopped) return
      if (running) return retryIn
      if (!next) continue
      const run = randomBytes(16).toString('hex')
      // Reserve local recovery state before the atomic start request. A
      // network retry uses the same run ID, never a second model invocation.
      const receipt = { id: next, run, ok: false, result: interrupted }
      this.write(receipt)
      let job
      try {
        job = await this.call('/' + next + '/start', {
          run,
          sessionProtocol: 1,
          ...(this.compactProtocol === 1 ? { compactProtocol: 1 } : {}),
          ...(this.continuationProtocol === 1 ? { reviewProtocol: 1 } : {}),
        })
      } catch (e) {
        if (![404, 409].includes(e.status)) throw e
        this.clear()
        return 2500
      }
      const { wake, task } = job
      if (
        wake?.target !== this.actor ||
        wake.id !== next ||
        wake.taskId !== task?.id ||
        wake.state !== 'running' ||
        !['ask', 'takeover'].includes(wake.mode) ||
        (wake.directedStart &&
          (job.compactProtocol !== 1 ||
            this.compactProtocol !== 1 ||
            wake.sender !== 'admin' ||
            wake.mode !== 'takeover' ||
            wake.continuation ||
            wake.sessionMode !== 'persistent' ||
            wake.sessionFirst !== next ||
            task.owner !== this.actor ||
            task.stage !== 'active' ||
            !wake.claimVersion ||
            wake.claimVersion !== task.version)) ||
        (wake.continuation &&
          (this.continuationProtocol !== 1 ||
            wake.mode !== 'takeover' ||
            !wake.claimVersion ||
            wake.claimVersion !== task.version ||
            task.owner !== this.actor ||
            task.stage !== 'active' ||
            task.reviewContinuation?.state !== 'running' ||
            task.reviewContinuation?.returnVersion !== wake.continuation.returnVersion)) ||
        (wake.mode === 'takeover' &&
          !wake.continuation &&
          !wake.directedStart &&
          (!wake.claimVersion ||
            wake.claimVersion !== task.version ||
            task.handoff?.to !== this.actor ||
            task.handoff?.from !== wake.sender))
      ) {
        await this.flush()
        throw Error('交付数据校验失败')
      }
      const firstPersistent = wake.sessionMode === 'persistent' && wake.sessionFirst === wake.id
      // At this point no model has run. A disconnect before the first
      // confirmation can safely recover a definite not-started receipt.
      if (firstPersistent) this.write({ ...receipt, notStarted: true })
      // The start response can predate a cancellation. Confirm ownership even
      // without a working WebSocket. A signal during this read makes the read
      // itself potentially stale. Do not yield between confirmation and invoke.
      let confirmed
      do {
        this.recheck = false
        confirmed = await this.next()
      } while (this.recheck && !this.stopped)
      if (confirmed.actor !== this.actor) throw Object.assign(Error('目标不匹配'), { status: 403 })
      if (confirmed.running !== next) {
        if (firstPersistent) {
          this.write({ ...receipt, notStarted: true })
          await this.flush()
        } else {
          this.clear()
          this.report({ job: next, state: 'invalidated' })
        }
        this.recheck = true
        continue
      }
      if (this.stopped) {
        if (firstPersistent) this.write({ ...receipt, notStarted: true })
        await this.flush()
        return
      }
      const abort = new AbortController()
      this.current = { id: next, abort }
      this.report({ job: next, state: 'running' })
      let result
      try {
        const confirm = async () => {
          let remote
          do {
            this.recheck = false
            remote = await this.next()
          } while (this.recheck && !this.stopped && !abort.signal.aborted)
          if (
            this.stopped ||
            abort.signal.aborted ||
            remote.actor !== this.actor ||
            remote.running !== next
          ) {
            abort.abort()
            return false
          }
          return true
        }
        if (abort.signal.aborted) result = { ...receipt, notStarted: true }
        else {
          // Before the invocation can launch any model, persist ambiguous
          // crash recovery. Only a returned pre-launch result may prove no start.
          if (firstPersistent) this.write(receipt)
          const material = async knownRevision => {
            const c = wake.continuation
            if (!c || job.compactProtocol !== 1 || this.compactProtocol !== 1) throw Error('接续协议不匹配')
            const data = await this.call('/' + next + '/material', { run, knownRevision })
            const d = data.decision
            if (
              !d ||
              d.round !== c.round ||
              d.returnVersion !== c.returnVersion ||
              d.phase !== c.phase ||
              d.decision !== 'changes' ||
              !d.feedback ||
              !Array.isArray(d.findings) ||
              (!data.instructions && (!knownRevision || knownRevision !== task.specRevision))
            )
              throw Error('接续内容与本轮不符')
            return data
          }
          const rememberMaterial = cleanup => this.write({ ...receipt, cleanup })
          result = await this.invoke(job, abort.signal, confirm, { material, rememberMaterial })
        }
      } catch {
        result = { ok: false, result: '未能在本机启动模型，请检查 CLI、绑定目录和权限' }
      } finally {
        this.current = null
      }
      this.write({
        ...receipt,
        ok: !!result.ok,
        result: result.result,
        ...(firstPersistent && !result.ok && result.notStarted === true ? { notStarted: true } : {}),
      })
      await this.flush()
      this.recheck = true
    }
  }
}
export function subscribe(key, delivery, report) {
  let stopped = false,
    socket,
    reconnect,
    heartbeat,
    retry,
    failures = 0,
    unanswered = false
  function defer(ms = 10000) {
    clearTimeout(retry)
    if (!stopped) retry = setTimeout(sync, ms + 100)
  }
  async function sync() {
    if (stopped) return
    try {
      const after = await delivery.signal()
      if (after) defer(after)
    } catch (err) {
      if ([401, 403].includes(err.status)) {
        report({ online: false, state: 'unpaired' })
        stop()
      } else {
        report({ state: 'retry' })
        defer(15000)
      }
    }
  }
  function connect() {
    if (stopped) return
    const ws = (socket = new WebSocket(endpoint.replace(/^http/, 'ws') + '/live', {
      headers: { Authorization: 'Bearer ' + key },
      origin: relayOrigin(),
      followRedirects: false,
      handshakeTimeout: 15000,
      maxPayload: 1024,
      perMessageDeflate: false,
    }))
    ws.on('open', () => {
      unanswered = false
      failures = 0
      report({ online: true, state: 'connected' })
      heartbeat = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return
        if (unanswered) ws.terminate()
        else {
          unanswered = true
          ws.ping()
        }
      }, 45000)
    })
    ws.on('pong', () => {
      unanswered = false
    })
    ws.on('message', bytes => {
      const text = bytes.toString()
      if (/^\d+$/.test(text)) void sync()
      if (text === 'signed-out') {
        report({ online: false, state: 'unpaired' })
        stop()
      }
    })
    ws.on('error', err => {
      if (err.message?.includes('401') || err.message?.includes('403')) {
        report({ online: false, state: 'unpaired' })
        stop()
      }
    })
    ws.on('close', () => {
      clearInterval(heartbeat)
      if (stopped) return
      report({ online: false, state: 'reconnecting' })
      reconnect = setTimeout(
        connect,
        Math.min(60000, 1500 * 2 ** Math.min(failures++, 6)) + Math.random() * 900,
      )
      // A proxy may temporarily refuse upgrades while normal HTTPS works.
      if (failures >= 2) void sync()
    })
  }
  function stop() {
    stopped = true
    clearTimeout(reconnect)
    clearTimeout(retry)
    clearInterval(heartbeat)
    delivery.stop()
    socket?.terminate()
  }
  connect()
  return { stop, drain: () => delivery.draining }
}
