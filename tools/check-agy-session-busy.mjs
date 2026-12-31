/** Optional real AGY test of exact busy metadata while restoring a synthetic
 * conversation. Never uses, lists, or prints another conversation ID. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { argumentsFor, binary, cleanEnvironment } from '../client/wake-model.mjs'
import { verifyProvider } from '../client/wake-sessions.mjs'
const base = join(process.cwd(), 'var', 'session-active-check')
mkdirSync(base, { recursive: true })
const cwd = mkdtempSync(join(realpathSync(base), 'agy-'))
function launch(prompt, id = null) {
  const child = spawn(binary('agy'), argumentsFor('agy', false, { kind: 'persistent', id }), {
    cwd,
    env: cleanEnvironment(),
    windowsHide: true,
    stdio: 'pipe',
  })
  let tail = '',
    sessionId = null,
    finished = false,
    responseStatus = null
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    const lines = (tail + chunk).split('\n')
    tail = lines.pop()
    for (const line of lines) {
      try {
        const item = JSON.parse(line)
        if (item.event === 'init') sessionId = item.conversation_id
        if (item.event === 'result') responseStatus = item.result?.status
      } catch {}
    }
  })
  child.stderr.resume()
  child.stdin.end(JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n')
  const closed = new Promise(resolve =>
    child.on('close', code => {
      finished = true
      resolve(code)
    }),
  )
  return {
    closed,
    get id() {
      return sessionId
    },
    get finished() {
      return finished
    },
    get status() {
      return responseStatus
    },
  }
}
const seed = launch('Synthetic local concurrency test only. Reply exactly READY, no tools.')
assert.equal(await seed.closed, 0)
assert.ok(seed.id)
verifyProvider('agy', seed.id, cwd)
const running = launch(
  'Synthetic local concurrency test. Output integers 1 through 250, one per line, no tools.',
  seed.id,
)
let checks = 0,
  busyRejected = false
while (!running.finished) {
  await delay(200)
  if (running.id && !running.finished) {
    try {
      verifyProvider('agy', seed.id, cwd)
    } catch (error) {
      busyRejected = /正忙/.test(String(error.message)) || busyRejected
    }
    checks++
  }
}
assert.equal(running.id, seed.id)
assert.equal(await running.closed, 0)
assert.equal(running.status, 'SUCCESS')
assert.ok(checks > 0 && busyRejected, 'did not observe selected active-session rejection')
verifyProvider('agy', seed.id, cwd)
console.log({ existingSameId: true, checks, busyRejected, returnedIdle: true })
