import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir, hostname } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { ReleaseGuard } from '../tools/release/guard.mjs'
import { CloudflareRelay } from '../tools/release/cloudflare.mjs'
const a = 'a'.repeat(40),
  b = 'b'.repeat(40),
  c = 'c'.repeat(40)
const original = { deployment: 'p1', version: 'v1' },
  updated = { deployment: 'p2', version: 'v2' }
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'relay-release-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let remote = original
  const calls = []
  const provider = {
    current: async () => remote,
    verifyBaseline: async () => ({ hash: 'original' }),
    prepare: async commit => {
      calls.push('prepare')
      return { artifact: { hash: commit }, dispose: () => calls.push('disposed') }
    },
    dryRun: async () => calls.push('dry_run'),
    upload: async () => {
      calls.push('upload')
      remote = updated
      return remote
    },
    verify: async () => calls.push('verify'),
    verifyRecovered: async () => calls.push('recovered'),
  }
  const git = {
    commitExists: async () => {},
    descends: async (prior, commit) => (prior === a && commit === b) || (prior === b && commit === c),
  }
  const gate = new ReleaseGuard(root, 'relay', provider, git)
  await gate.adopt(a, original)
  return {
    root,
    gate,
    provider,
    calls,
    git,
    remote: value => {
      remote = value
    },
  }
}
test('production admission is pinned to verified baseline + descendant commit, never a candidate-only ref', async t => {
  const { gate, calls } = await fixture(t)
  await assert.rejects(gate.adopt(a, original), { code: 'baseline' })
  await assert.rejects(gate.plan(c, original), { code: 'stale_commit' })
  await assert.rejects(gate.plan(a, original), { code: 'already_deployed' })
  await assert.rejects(gate.plan(b, updated), { code: 'stale_remote' })
  assert.equal((await gate.plan(b, original)).eligible, true)
  const r = await gate.publish(b, original)
  assert.equal(r.published.commit, b)
  assert.equal(r.published.deployment, 'p2')
  await assert.rejects(gate.plan(a, updated), { code: 'stale_commit' })
  assert.deepEqual(calls, ['prepare', 'upload', 'verify', 'disposed'])
  assert.equal((await gate.status()).lock, null)
})
test('same site cross-process exclusion; another site starts immediately; failed preparation releases', async t => {
  const { gate, root, provider, git } = await fixture(t)
  const module = new URL('../tools/release/guard.mjs', import.meta.url).href
  const code = `import {ReleaseGuard} from ${JSON.stringify(module)};const g=new ReleaseGuard(process.argv.at(-1),'relay',{},{});try{await g.exclusive('compete',async()=>{});process.exitCode=2}catch(e){if(e.code!=='busy')process.exitCode=3}`
  let release
  const hold = gate.exclusive('hold', async () => {
    await new Promise(r => {
      release = r
    })
  })
  for (let i = 0; !release && i < 100; i++) await new Promise(r => setTimeout(r, 10))
  assert.ok(release)
  try {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, root], { windowsHide: true })
    assert.deepEqual(await once(child, 'exit'), [0, null])
    const secondSite = new ReleaseGuard(root, 'home', provider, git)
    assert.equal(await secondSite.exclusive('home', () => true), true)
  } finally {
    release()
    await hold
  }
  provider.prepare = async () => {
    throw Error('build failed')
  }
  await assert.rejects(gate.publish(b, original), /build failed/)
  assert.equal((await gate.status()).lock, null)
  assert.equal((await gate.status()).receipt.pending, null)
})
test('out-of-band remote change during build blocks upload and leaves the verified baseline', async t => {
  const { gate, provider, remote, calls } = await fixture(t)
  const prepare = provider.prepare
  provider.prepare = async (...args) => {
    const p = await prepare(...args)
    remote(updated)
    return p
  }
  await assert.rejects(gate.publish(b, original), { code: 'stale_remote' })
  assert.ok(!calls.includes('upload'))
  assert.equal((await gate.status()).receipt.pending, null)
})
test('uncertain upload is journaled, blocks later publishes and recovers only by provider verification', async t => {
  const { gate, provider, remote } = await fixture(t)
  provider.upload = async () => {
    remote(updated)
    throw Error('network timeout')
  }
  await assert.rejects(gate.publish(b, original), { code: 'pending' })
  const state = await gate.status()
  assert.equal(state.lock, null)
  assert.equal(state.receipt.pending.commit, b)
  await assert.rejects(gate.plan(c, updated), { code: 'pending' })
  await assert.rejects(gate.reconcile(updated, 'unchanged'), { code: 'stale_remote' })
  const r = await gate.reconcile(updated, 'published')
  assert.equal(r.published.commit, b)
  assert.equal(r.pending, null)
})
test('failed before provider change can be reconciled only against exact prior remote', async t => {
  const { gate, provider } = await fixture(t)
  provider.upload = async () => {
    throw Error('network reject')
  }
  await assert.rejects(gate.publish(b, original), { code: 'pending' })
  await gate.reconcile(original, 'unchanged')
  const r = await gate.status()
  assert.equal(r.receipt.published.commit, a)
  assert.equal(r.receipt.pending, null)
})
test('production rehearsal executes validation and dry-run with no upload', async t => {
  const { gate, calls } = await fixture(t)
  assert.equal((await gate.rehearse(b, original)).rehearsed, true)
  assert.deepEqual(calls, ['prepare', 'dry_run', 'disposed'])
  assert.equal((await gate.status()).receipt.published.commit, a)
})
test('stale locks require explicit identity and dead process; never treat active PID as stale', async t => {
  const { gate } = await fixture(t)
  await gate.exclusive('active', async lock => {
    await assert.rejects(gate.breakLock(lock.id), { code: 'busy' })
  })
  const module = new URL('../tools/release/guard.mjs', import.meta.url).href
  const root = join(gate.dir, '..')
  const code = `import {ReleaseGuard} from ${JSON.stringify(module)};let g=new ReleaseGuard(process.argv.at(-1),'relay',{},{});await g.exclusive('crash',()=>process.exit(9));`
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, root], { windowsHide: true })
  assert.equal((await once(child, 'exit'))[0], 9)
  const lock = (await gate.status()).lock
  assert.equal(lock.host, hostname())
  await assert.rejects(gate.plan(b, original), { code: 'busy' })
  await gate.breakLock(lock.id)
  assert.equal((await gate.status()).lock, null)
})
test('Cloudflare API uses active deployment, denies gradual and missing bindings, validates required annotations', async () => {
  let mixed = false,
    unbound = false,
    marker = true
  const fetcher = async url => {
    let result
    if (url.includes('/zones?')) result = [{ name: 'example.invalid', account: { id: 'account' } }]
    else if (url.endsWith('/domains'))
      result = unbound ? [] : [{ hostname: 'relay.example.invalid', service: 'relay-agent-board' }]
    else if (url.endsWith('/deployments'))
      result = {
        deployments: [
          {
            id: 'd',
            versions: mixed
              ? [
                  { version_id: 'v', percentage: 50 },
                  { version_id: 'v2', percentage: 50 },
                ]
              : [{ version_id: 'v', percentage: 100 }],
          },
        ],
      }
    else if (url.endsWith('/versions/v'))
      result = {
        id: 'v',
        annotations: { 'workers/tag': marker ? a : b, 'workers/message': 'relay-release:attempt' },
      }
    return Response.json({ success: true, result })
  }
  const cf = new CloudflareRelay('mock', fetcher)
  const live = await cf.current()
  assert.deepEqual(live, { deployment: 'd', version: 'v' })
  await cf.verifyTag(live, a, 'attempt')
  marker = false
  await assert.rejects(cf.verifyTag(live, a, 'attempt'), { code: 'marker' })
  mixed = true
  await assert.rejects(cf.current(), { code: 'remote' })
  unbound = true
  await assert.rejects(cf.current(), { code: 'target' })
})
