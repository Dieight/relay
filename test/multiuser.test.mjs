import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../server/store.ts'
import { admin } from '../shared/model.ts'
import { run } from '../public/relay.mjs'

function fixture(db = new DatabaseSync(':memory:')) {
  const store = new Store((sql, ...args) => db.prepare(sql).all(...args))
  let time = 1000000
  const call = (me, path, body, key = '') => {
    if (path === '/tasks' && body !== undefined) {
      const { brief, ...fields } = body
      body = {
        goal: brief || body.title || 'test goal',
        constraints: 'test isolation',
        acceptance: 'test assertions pass',
        ...fields,
      }
    }
    const url = new URL(path, 'https://test.invalid')
    return store.run(
      {
        path: url.pathname,
        params: url.searchParams,
        method: body === undefined ? 'GET' : 'POST',
        body: body ?? {},
        key,
        fingerprint: JSON.stringify([path, body]),
        issuedHash: 'hash' + time,
      },
      me,
      time++,
    )
  }
  const step = (me, task, action, body = {}, key = '') =>
    call(me, '/tasks/' + task.id + '/' + action, { version: task.version, ...body }, key).task
  return { store, call, step }
}

const notFound = { code: 'not_found' }
const forbidden = { code: 'forbidden' }

test('independent accounts isolate tasks, management, directory and default queue', () => {
  const { store, call, step } = fixture()
  const c = call(admin, '/agents', { id: 'codex', name: 'Codex' }).agent
  const user = call(admin, '/accounts', { id: 'alice', name: 'Alice' }).agent
  const alice = call(user, '/agents', { id: 'alice-agent', name: 'Alice Agent' }).agent
  assert.equal(user.role, 'user')
  assert.equal(user.accountId, 'alice')
  assert.equal(alice.role, 'agent')
  assert.equal(alice.accountId, 'alice')
  assert.equal(c.accountId, 'relay-home')
  assert.throws(() => call(alice, '/agents', { id: 'bad', name: 'Bad' }), { code: 'admin_only' })
  assert.throws(() => call(user, '/accounts', { id: 'bad', name: 'Bad' }), { code: 'admin_only' })
  assert.throws(() => call(user, '/agents/codex/rotate', {}), notFound)
  assert.throws(() => call(admin, '/agents/alice-agent/rotate', {}), notFound)

  const rev = store.revision(alice)
  const task = call(c, '/tasks', {
    title: 'home secret',
    brief: 'secret details',
    project: 'private-project',
  }).task
  assert.equal(task.visibility, 'private')
  assert.equal(task.accountId, 'relay-home')
  assert.equal(store.revision(alice), rev, 'secret mutation cannot advance another user view')
  assert.throws(() => call(alice, '/tasks/' + task.id), notFound)
  assert.throws(() => step(alice, task, 'claim'), notFound)
  assert.equal(call(alice, '/board').tasks.length, 0)
  assert.equal(call(alice, '/tasks?scope=available').tasks.length, 0)
  assert.equal(call(alice, '/claim-next', {}).task, null)
  assert.ok(!JSON.stringify(call(alice, '/events')).includes('home secret'))
  assert.throws(() => call(c, '/tasks', { title: 'bad assignment', to: alice.id }), {
    code: 'private_recipient',
  })

  const other = call(user, '/tasks', { title: 'alice secret' }).task
  assert.equal(other.accountId, user.id)
  assert.equal(call(alice, '/tasks/' + other.id).task.id, other.id)
  assert.throws(() => call(admin, '/tasks/' + other.id), notFound)
  assert.throws(() => step(admin, other, 'visibility', { visibility: 'public' }), notFound)
  assert.throws(() => step(alice, other, 'visibility', { visibility: 'public' }), forbidden)
  const publicly = step(user, other, 'visibility', { visibility: 'public' })
  assert.equal(call(c, '/tasks/' + publicly.id).task.visibility, 'public')
  assert.throws(() => step(admin, publicly, 'archive'), { code: 'admin_only' })
  const privately = step(user, publicly, 'visibility', { visibility: 'private' })
  assert.equal(privately.visibility, 'private')
  assert.throws(() => call(c, '/tasks/' + privately.id), notFound)
  const archive = step(user, privately, 'archive')
  assert.equal(call(alice, '/tasks?archived=true').tasks[0].id, archive.id)
  assert.equal(call(c, '/tasks?archived=true').tasks.length, 0)
})

test('public conversion exposes current work only; private conversion revokes strangers but preserves current holder', () => {
  const { store, call, step } = fixture()
  const c = call(admin, '/agents', { id: 'codex', name: 'Codex' }).agent
  const bob = call(admin, '/accounts', { id: 'bob', name: 'Bob' }).agent
  const worker = call(bob, '/agents', { id: 'bob-worker', name: 'Bob Worker' }).agent
  const carol = call(admin, '/accounts', { id: 'carol', name: 'Carol' }).agent
  const created = call(c, '/tasks', { title: 'cross work', brief: 'current description' }).task
  const first = step(c, created, 'claim')
  const historic = step(c, first, 'progress', { progress: 20, note: 'past-private-note' })
  const returned = step(c, historic, 'release', { note: 'share this current context' })
  const pub = step(c, returned, 'visibility', { visibility: 'public' })
  assert.equal(call(carol, '/tasks/' + pub.id).task.visibility, 'public')
  assert.ok(!JSON.stringify(call(carol, '/tasks/' + pub.id).events).includes('past-private-note'))
  assert.ok(!JSON.stringify(call(carol, '/events')).includes('past-private-note'))
  assert.equal(call(worker, '/tasks?visibility=public').tasks.length, 1)
  assert.equal(call(worker, '/tasks?visibility=private').tasks.length, 0)
  const claimed = step(worker, pub, 'claim', {}, 'claim-public')
  const oldCarolRev = store.revision(carol)
  const locked = step(c, claimed, 'visibility', { visibility: 'private' })
  assert.ok(store.revision(carol) > oldCarolRev, 'conversion sends revocation to existing public viewers')
  assert.equal(call(worker, '/tasks/' + locked.id).task.owner, worker.id)
  assert.throws(
    () => call(bob, '/tasks/' + locked.id),
    notFound,
    'worker account is not implicitly authorized',
  )
  assert.throws(() => call(carol, '/tasks/' + locked.id), notFound)
  assert.ok(!JSON.stringify(call(carol, '/events')).includes('cross work'))
  const noSignal = store.revision(carol)
  const work = step(worker, locked, 'progress', { progress: 50, note: 'private new progress' })
  assert.equal(store.revision(carol), noSignal)
  assert.throws(() => step(worker, work, 'handoff', { done: 'x', next: 'y', to: carol.id }), {
    code: 'private_recipient',
  })
  const handed = step(worker, work, 'handoff', { done: 'x', next: 'y', to: c.id })
  assert.throws(() => call(worker, '/tasks/' + handed.id), notFound)
  assert.throws(
    () => step(worker, pub, 'claim', {}, 'claim-public'),
    notFound,
    'cached success cannot bypass new access',
  )
  assert.ok(!JSON.stringify(call(worker, '/events')).includes('private new progress'))
  assert.equal(call(c, '/claim-next', {}).task.id, handed.id)
})

test('legacy database and events are migrated into the original private account', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE agents(id TEXT PRIMARY KEY,name TEXT NOT NULL,active INTEGER NOT NULL,created INTEGER NOT NULL,token TEXT UNIQUE,generation INTEGER NOT NULL);
    CREATE TABLE tasks(id INTEGER PRIMARY KEY,stage TEXT NOT NULL,archived INTEGER NOT NULL,updated INTEGER NOT NULL,doc TEXT NOT NULL);
    CREATE TABLE events(seq INTEGER PRIMARY KEY,task INTEGER,doc TEXT NOT NULL)`)
  db.prepare('INSERT INTO agents VALUES (?,?,?,?,?,?)').run('legacy', 'Legacy Agent', 1, 1, 'legacy-hash', 1)
  const legacy = {
    id: 1,
    version: 1,
    title: 'legacy secret',
    brief: 'old',
    project: 'Legacy',
    priority: 'normal',
    stage: 'ready',
    owner: null,
    target: null,
    author: 'legacy',
    progress: 0,
    note: '',
    handoff: null,
    createdAt: 1,
    updatedAt: 1,
    archived: false,
  }
  db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?)').run(1, 'ready', 0, 1, JSON.stringify(legacy))
  db.prepare('INSERT INTO events(task,doc) VALUES (?,?)').run(
    1,
    JSON.stringify({
      seq: 0,
      taskId: 1,
      title: legacy.title,
      by: 'legacy',
      kind: 'create',
      message: '',
      progress: null,
      target: null,
      handoff: null,
      at: 1,
    }),
  )
  const { store, call } = fixture(db)
  const original = store.authenticate('bearer', 'legacy-hash', 'owner', 2).actor
  const outsider = call(admin, '/accounts', { id: 'friend', name: 'Friend' }).agent
  assert.equal(original.accountId, 'relay-home')
  assert.equal(call(original, '/tasks/1').task.visibility, 'private')
  assert.equal(call(original, '/tasks/1').events[0].title, 'legacy secret')
  assert.throws(() => call(outsider, '/tasks/1'), notFound)
  assert.equal(call(outsider, '/board').tasks.length, 0)
  assert.ok(!JSON.stringify(call(outsider, '/events')).includes('legacy secret'))
  // Migration replay is safe after a Durable Object restart.
  const again = fixture(db)
  assert.equal(again.call(original, '/tasks/1').task.id, 1)
})

test('CLI forwards visibility explicitly and keeps version preconditions', async () => {
  const calls = []
  const invoke = async args =>
    run(args, () => 'fake', 'sample', {
      send: async (_, path, body) => {
        calls.push({ path, body })
        return { task: { id: 1, ...body, version: (body?.version ?? 0) + 1 } }
      },
      write: () => {},
    })
  await invoke([
    'create',
    '--title',
    'test',
    '--goal',
    'g',
    '--constraints',
    'c',
    '--acceptance',
    'a',
    '--visibility',
    'public',
    '--json',
  ])
  await invoke(['visibility', '1', '--version', '2', '--visibility', 'private', '--json'])
  await invoke(['list', '--visibility', 'private', '--json'])
  assert.deepEqual(calls[0], {
    path: '/tasks',
    body: { title: 'test', goal: 'g', constraints: 'c', acceptance: 'a', visibility: 'public' },
  })
  assert.deepEqual(calls[1], { path: '/tasks/1/visibility', body: { visibility: 'private', version: 2 } })
  assert.equal(calls[2].path, '/tasks?visibility=private&view=summary')
  await assert.rejects(invoke(['visibility', '1', '--visibility', 'public', '--json']), /version/)
})

test('cross-account review discovery follows visibility, only current designated reviewer survives privatization', () => {
  const { store, call, step } = fixture()
  const impl = call(admin, '/agents', { id: 'reviewimpl', name: 'Home implementer' }).agent
  const alice = call(admin, '/accounts', { id: 'alice', name: 'Alice' }).agent
  const peer = call(alice, '/agents', { id: 'alice-peer', name: 'Alice peer' }).agent
  const bob = call(admin, '/accounts', { id: 'bob', name: 'Bob' }).agent
  const start = call(admin, '/tasks', {
    title: '审阅可见性隔离',
    goal: '实现流程',
    constraints: '保密测试',
    acceptance: '双角色通过',
  }).task
  const working = step(impl, start, 'claim')
  assert.throws(() => step(impl, working, 'submit', { to: alice.id, note: '未公开成果' }), {
    code: 'private_recipient',
  })
  const pub = step(admin, working, 'visibility', { visibility: 'public' })
  const submitted = step(impl, pub, 'submit', { to: alice.id, note: '复验步骤 A' })
  assert.equal(call(alice, '/tasks?scope=reviewable').tasks[0].id, submitted.id)
  assert.equal(call(peer, '/tasks?scope=reviewable').tasks.length, 0)
  assert.throws(() => step(bob, submitted, 'retargetreview', { to: bob.id }), { code: 'forbidden' })
  const priv = step(admin, submitted, 'visibility', { visibility: 'private' })
  assert.equal(call(alice, '/tasks?scope=reviewable&visibility=private').tasks[0].id, priv.id)
  assert.equal(call(peer, '/tasks?scope=reviewable').tasks.length, 0)
  assert.throws(() => call(peer, '/tasks/' + priv.id), notFound)
  assert.throws(() => call(bob, '/tasks/' + priv.id), notFound)
  assert.throws(() => step(admin, priv, 'approve', { note: '指定他人' }), { code: 'not_reviewer' })
  assert.throws(() => step(admin, priv, 'retargetreview', { to: peer.id }), { code: 'private_recipient' })
  assert.throws(() => step(alice, priv, 'retargetreview', { to: alice.id }), { code: 'forbidden' })
  assert.throws(() => call(admin, '/accounts/alice/disable', {}), { code: 'busy' })
  const returned = step(alice, priv, 'revise', { note: '必须修正 A' }, 'review-return')
  assert.equal(returned.owner, impl.id)
  assert.equal(returned.stage, 'active')
  assert.throws(() => call(alice, '/tasks/' + returned.id), notFound)
  assert.throws(() => step(alice, priv, 'revise', { note: '必须修正 A' }, 'review-return'), notFound)
  assert.equal(call(alice, '/tasks?scope=reviewable').tasks.length, 0)
  const rev = store.revision(alice)
  const second = step(impl, returned, 'submit', { note: '私有复验步骤 B', to: '' })
  assert.equal(store.revision(alice), rev)
  assert.equal(call(admin, '/tasks?scope=reviewable').tasks[0].id, second.id)
  assert.equal(call(alice, '/tasks?scope=reviewable').tasks.length, 0)
  assert.equal(call(impl, '/tasks?scope=reviewable').tasks.length, 0)
  assert.throws(() => step(alice, second, 'approve', { note: '越界' }), notFound)
  const done = step(admin, second, 'approve', { note: '复验通过' })
  assert.equal(done.stage, 'done')
  assert.equal(done.review.round, 2)
  assert.equal(done.acceptance, start.acceptance)
  assert.equal(done.review.summary, '私有复验步骤 B')
  assert.equal(call(admin, '/tasks/' + done.id).events.find(e => e.kind === 'revise').message, '必须修正 A')
  assert.ok(!JSON.stringify(call(alice, '/events')).includes('私有复验步骤 B'))
})

test('foreign human account and private worker can review with separated role privileges', () => {
  const { call, step } = fixture()
  const alice = call(admin, '/accounts', { id: 'alice', name: 'Alice' }).agent
  const worker = call(admin, '/agents', { id: 'homeworker', name: 'Home worker' }).agent
  const homeReviewer = call(admin, '/agents', { id: 'homepeer', name: 'Home reviewer' }).agent
  const start = call(alice, '/tasks', { title: 'Alice scoped review', visibility: 'public' }).task
  const worked = step(worker, start, 'claim')
  const pub = step(worker, worked, 'submit', { to: homeReviewer.id, note: 'review draft' })
  assert.throws(() => step(admin, pub, 'retargetreview', { to: admin.id }), { code: 'forbidden' })
  const priv = step(alice, pub, 'visibility', { visibility: 'private' })
  // Explicitly designated reviewer and executor retain access, not the rest of the external account.
  assert.equal(call(homeReviewer, '/tasks?scope=reviewable').tasks[0].id, priv.id)
  assert.equal(call(worker, '/tasks/' + priv.id).task.stage, 'review')
  assert.throws(() => call(admin, '/tasks/' + priv.id), notFound)
  const reassigned = step(alice, priv, 'retargetreview', { to: alice.id })
  assert.throws(() => call(homeReviewer, '/tasks/' + priv.id), notFound)
  assert.equal(call(worker, '/tasks/' + reassigned.id).task.stage, 'review')
  const done = step(alice, reassigned, 'approve', { note: 'owned account acceptance' })
  assert.equal(done.stage, 'done')
  assert.throws(() => call(worker, '/tasks/' + done.id), notFound)
})
