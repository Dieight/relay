import test from 'node:test'
import assert from 'node:assert/strict'
import { relayOrigin as cliOrigin } from '../public/relay.mjs'
import { relayOrigin as clientOrigin, instancePath } from '../client/config.mjs'
import { fixture } from './wake-fixture.mjs'
test('explicit origin validation and per-instance local state isolation', () => {
  const good = [
    'https://a.example.test',
    'https://B.example.test/',
    'http://127.0.0.1:8791',
    'http://localhost:8791',
    'http://[::1]:8791',
  ]
  for (const v of good) assert.equal(cliOrigin(v), clientOrigin(v))
  for (const bad of [
    'http://a.example.test',
    'https://name:pw@a.example.test',
    'https://a.example.test/other',
    'https://a.example.test?x=1',
    'file:///tmp/x',
    'https://a.example.test/#section',
  ]) {
    assert.throws(() => cliOrigin(bad))
    assert.throws(() => clientOrigin(bad))
  }
  const e = { LOCALAPPDATA: 'sandbox', RELAY_ORIGIN: 'https://a.example.test' }
  assert.equal(
    instancePath('wake', e),
    instancePath('wake', { ...e, RELAY_ORIGIN: 'https://A.example.test/' }),
  )
  assert.notEqual(
    instancePath('credentials', e),
    instancePath('credentials', { ...e, RELAY_ORIGIN: 'https://b.example.test' }),
  )
})
test('Worker only serves configured public hostname and preserves local access', async t => {
  const f = await fixture(undefined, { hostname: 'tasks.example.test' })
  t.after(() => f.mf.dispose())
  assert.equal((await f.call('admin', '/me')).me.id, 'admin')
  const reject = await f.mf.dispatchFetch('https://unrelated.example.test/api/v1/me', {
    headers: { Authorization: 'Bearer ' + f.token.admin },
  })
  assert.equal(reject.status, 404)
  const local = await f.mf.dispatchFetch('http://127.0.0.1/api/v1/me', {
    headers: { Authorization: 'Bearer ' + f.token.admin },
  })
  assert.equal(local.status, 200)
})
