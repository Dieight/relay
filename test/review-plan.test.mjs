import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../server/store.ts'
import { admin, defaultRoutineReviewer } from '../shared/model.ts'
const sections = { title: '审核策略', goal: '实现', constraints: '限定范围', acceptance: '可实际复核' }
function setup(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const store = new Store((sql, ...args) => db.prepare(sql).all(...args))
  let time = 100
  const call = (me, path, body, key = '') => {
    const url = new URL(path, 'https://fixture.invalid')
    return store.run(
      {
        path: url.pathname,
        params: url.searchParams,
        body: body ?? {},
        key,
        issuedHash: 'hash' + time,
        fingerprint: JSON.stringify(body),
        method: body ? 'POST' : 'GET',
      },
      me,
      time++,
    )
  }
  const agent = (id, extra = {}) => call(admin, '/agents', { id, name: id, ...extra }).agent
  const dot = agent('dot'),
    reviewer = agent('dot-review', { role: 'reviewer' }),
    other = agent('builder'),
    outsider = call(admin, '/accounts', { id: 'external', name: 'external' }).agent
  const make = (me, body = {}) => call(me, '/tasks', { ...sections, ...body }).task
  const step = (me, task, action, body = {}) =>
    call(me, '/tasks/' + task.id + '/' + action, { version: task.version, ...body }).task
  return { call, store, dot, reviewer, other, outsider, make, step }
}
test('new routine Dot task defaults to configured independent reviewer; private review-only identity receives no access until actual submission', t => {
  const { call, dot, reviewer, other, make, step, store } = setup(t)
  assert.equal(reviewer.role, 'reviewer')
  const task = make(dot, { to: dot.id })
  const secret = make(dot, { title: 'unrelated-secret' })
  const pub = make(dot, { title: 'unrelated-public', visibility: 'public', reviewMode: 'public' })
  assert.deepEqual(task.reviewPlan, { mode: 'independent', level: 'routine', to: reviewer.id })
  for (const x of [task, secret, pub])
    assert.throws(() => call(reviewer, '/tasks/' + x.id), { code: 'not_found' })
  assert.equal(call(reviewer, '/board').tasks.length, 0)
  assert.deepEqual(
    call(reviewer, '/agents').actors.map(a => a.id),
    [reviewer.id],
  )
  assert.equal(call(reviewer, '/events').events.length, 0)
  assert.throws(() => make(reviewer), { code: 'review_only' })
  assert.throws(() => call(reviewer, '/claim-next', {}), { code: 'review_only' })
  assert.throws(() => call(reviewer, '/agents', { id: 'hack', name: 'hack' }), { code: 'admin_only' })
  assert.throws(() => make(dot, { to: reviewer.id }), { code: 'review_only' })
  const working = step(dot, task, 'claim')
  const s = step(dot, working, 'submit', { note: '实际交付' })
  assert.equal(s.review.to, reviewer.id)
  assert.equal(s.review.mode, 'independent')
  assert.equal(call(reviewer, '/tasks?scope=reviewable').tasks[0].id, s.id)
  assert.equal(call(reviewer, '/board').tasks.length, 1)
  assert.ok(call(reviewer, '/events').events.every(e => e.taskId === s.id))
  assert.throws(() => step(dot, s, 'approve', { note: '同身份' }), { code: 'self_review' })
  assert.throws(() => step(other, s, 'approve', { note: '无授权' }), { code: 'not_reviewer' })
  assert.throws(() => step(reviewer, s, 'progress', { note: '不能执行' }), { code: 'review_only' })
  assert.throws(() => call(reviewer, '/tasks/' + secret.id), { code: 'not_found' })
  const back = step(reviewer, s, 'revise', { note: '请补证据' })
  assert.throws(() => call(reviewer, '/tasks/' + s.id), { code: 'not_found' })
  const s2 = step(dot, back, 'submit', { note: '新证据' })
  assert.equal(s2.review.to, reviewer.id)
  const final = step(reviewer, s2, 'approve', { note: '独立实测通过' })
  assert.equal(final.stage, 'done')
  assert.equal(final.review.decidedBy, reviewer.id)
  assert.equal(call(reviewer, '/tasks?scope=reviewable').tasks.length, 0)
  assert.throws(() => call(reviewer, '/tasks/' + s.id), { code: 'not_found' })
  assert.equal(
    call(dot, '/tasks/' + s.id).events.filter(e => e.kind === 'approve')[0].reviewMode,
    'independent',
  )
})
test('self review is explicit creation-only, limited to original account @dot and labelled in every audit layer', t => {
  const { call, dot, reviewer, other, outsider, make, step } = setup(t)
  for (const actor of [reviewer, other, outsider, admin])
    assert.throws(() => make(actor, { reviewMode: 'self' }))
  assert.throws(() => make(dot, { reviewMode: 'self', reviewLevel: 'oversight' }))
  assert.throws(() => make(dot, { reviewMode: 'self', to: other.id }))
  const plain = make(dot, { to: dot.id })
  assert.throws(() => step(dot, plain, 'edit', { reviewMode: 'self' }), { code: 'self_review' })
  const task = make(dot, { reviewMode: 'self' })
  assert.equal(task.target, dot.id)
  const working = step(dot, task, 'claim')
  const s = step(dot, working, 'submit', { note: '自查交付记录' })
  assert.equal(s.review.mode, 'self')
  assert.equal(s.review.to, dot.id)
  assert.ok(call(dot, '/tasks?scope=reviewable').tasks.some(t => t.id === s.id))
  assert.throws(() => step(admin, s, 'approve', { note: '未指定' }), { code: 'not_reviewer' })
  const final = step(dot, s, 'approve', { note: '明确自审并记录证据' })
  assert.equal(final.review.mode, 'self')
  assert.equal(final.review.decidedBy, 'dot')
  const history = call(admin, '/tasks/' + task.id).events
  assert.equal(history.find(e => e.kind === 'approve').reviewMode, 'self')
  assert.equal(history.find(e => e.kind === 'submit').reviewMode, 'self')
  assert.equal(history.find(e => e.kind === 'create').reviewPlan.mode, 'self')
  // Handing away a self task drops the exception; it cannot authorize another executor to self-review.
  const another = make(dot, { reviewMode: 'self' })
  const transfer = step(dot, step(dot, another, 'claim'), 'handoff', {
    to: other.id,
    done: '已开始',
    next: '接手',
  })
  assert.equal(transfer.reviewPlan.mode, 'independent')
  const acquired = step(other, transfer, 'claim')
  assert.throws(() => step(other, acquired, 'submit', { to: other.id, note: '自审' }), {
    code: 'self_review',
  })
})
test('oversight policy requires advance designated reviewer, forbids submitter bypass and preserves authorization on visibility changes', t => {
  const { call, dot, other, reviewer, outsider, make, step } = setup(t)
  assert.throws(() => make(dot, { reviewLevel: 'oversight', reviewMode: 'public' }))
  assert.throws(() => make(dot, { reviewLevel: 'oversight', reviewer: outsider.id }), {
    code: 'private_recipient',
  })
  assert.throws(() => make(dot, { reviewLevel: 'oversight', reviewer: other.id, to: other.id }))
  const t0 = make(dot, { reviewLevel: 'oversight', reviewer: 'admin', to: dot.id })
  assert.equal(t0.reviewPlan.to, 'admin')
  assert.throws(() => step(dot, t0, 'edit', { reviewLevel: 'routine' }))
  const running = step(dot, t0, 'claim')
  assert.throws(() => step(dot, running, 'submit', { to: '', note: '不应公共' }), { code: 'review_plan' })
  assert.throws(() => step(dot, running, 'submit', { to: reviewer.id, note: '不应改派' }), {
    code: 'review_plan',
  })
  const s = step(dot, running, 'submit', { note: '实际证据' })
  assert.equal(s.review.to, 'admin')
  assert.throws(() => step(dot, s, 'retargetreview', { to: other.id }), { code: 'review_plan' })
  assert.throws(() => step(admin, s, 'retargetreview', { to: '' }))
  const retargeted = step(admin, s, 'retargetreview', { to: reviewer.id })
  assert.equal(retargeted.reviewPlan.to, reviewer.id)
  assert.equal(step(reviewer, retargeted, 'approve', { note: '实际证据复验' }).stage, 'done')
  // Planned foreign reviewer not given access after task changes private; assignment must be corrected.
  const x = make(dot, { visibility: 'public', reviewLevel: 'oversight', reviewer: outsider.id, to: dot.id })
  const priv = step(dot, step(dot, x, 'claim'), 'visibility', { visibility: 'private' })
  assert.throws(() => call(outsider, '/tasks/' + x.id), { code: 'not_found' })
  assert.throws(() => step(dot, priv, 'submit', { note: '不该泄漏' }), { code: 'private_recipient' })
})
test('ordinary task must explicitly arrange another reviewer or public; legacy record remains backwards compatible', t => {
  const { store, call, make, other, step } = setup(t)
  const fresh = make(other, { reviewer: '' })
  assert.equal(fresh.reviewPlan.mode, 'independent')
  assert.equal(fresh.reviewPlan.to, null)
  const active = step(other, fresh, 'claim')
  assert.throws(() => step(other, active, 'submit', { note: '无安排' }), { code: 'reviewer_required' })
  const s = step(other, active, 'submit', { to: '', note: '明确公共' })
  assert.equal(s.review.mode, 'public')
  const old = make(other, { reviewMode: 'public' })
  delete old.reviewPlan
  store.sql('UPDATE tasks SET doc=? WHERE id=?', JSON.stringify(old), old.id)
  const legacy = step(other, step(other, old, 'claim'), 'submit', { note: '原工单' })
  assert.equal(legacy.review.to, null)
  assert.equal(legacy.reviewPlan, undefined)
})

test('account-wide default applies to all home task authors only and explicit strategy overrides remain stable', t => {
  const { call, store, dot, reviewer, other, outsider, make, step } = setup(t)
  const codex = call(admin, '/agents', { id: 'codex', name: 'Codex' }).agent,
    agy = call(admin, '/agents', { id: 'agy', name: 'AGY' }).agent
  const foreign = call(outsider, '/agents', { id: 'foreignworker', name: 'Foreign worker' }).agent
  for (const author of [admin, dot, other, codex, agy]) {
    for (const visibility of ['private', 'public']) {
      const created = make(author, { visibility, title: 'routine ' + author.id })
      assert.deepEqual(created.reviewPlan, { mode: 'independent', level: 'routine', to: reviewer.id })
      assert.throws(() => call(reviewer, '/tasks/' + created.id), { code: 'not_found' })
      const active = step(author, created, 'claim')
      assert.equal(step(author, active, 'submit', { note: '例行交付证据' }).review.to, reviewer.id)
    }
  }
  for (const author of [outsider, foreign])
    for (const visibility of ['private', 'public']) {
      assert.equal(make(author, { visibility }).reviewPlan.to, null)
      assert.throws(() => make(author, { visibility, reviewLevel: 'oversight' }))
    }
  for (const actor of [admin, codex, agy]) {
    const publicTask = make(actor, { reviewMode: 'public' })
    assert.deepEqual(publicTask.reviewPlan, { mode: 'public', level: 'routine', to: null })
    assert.equal(make(actor, { reviewer: other.id }).reviewPlan.to, other.id)
    assert.equal(make(actor, { reviewer: '' }).reviewPlan.to, null)
    assert.equal(make(actor, { reviewLevel: 'oversight', reviewer: 'admin' }).reviewPlan.to, 'admin')
    assert.deepEqual(make(actor, { reviewLevel: 'oversight' }).reviewPlan, {
      mode: 'independent',
      level: 'oversight',
      to: reviewer.id,
    })
  }
  assert.equal(make(dot, { reviewMode: 'self' }).reviewPlan.to, 'dot')
  const legacy = make(admin, { reviewer: '' })
  const raw = { ...legacy }
  delete raw.reviewPlan
  store.sql('UPDATE tasks SET doc=? WHERE id=?', JSON.stringify(raw), raw.id)
  assert.equal(step(admin, raw, 'edit', { title: '旧版只改标题' }).reviewPlan, undefined)
  const deferred = make(admin, { reviewer: '' })
  assert.equal(step(admin, deferred, 'edit', { title: '已有仍待安排' }).reviewPlan.to, null)
})
test('default lookup fails closed when the scoped role is missing, inactive, or belongs to another account', t => {
  const { call, dot, reviewer, make } = setup(t)
  assert.equal(defaultRoutineReviewer([reviewer], 'relay-home'), 'dot-review')
  assert.equal(defaultRoutineReviewer([], 'relay-home'), null)
  assert.equal(defaultRoutineReviewer([{ ...reviewer, role: 'agent' }], 'relay-home'), null)
  assert.equal(defaultRoutineReviewer([{ ...reviewer, accountId: 'external' }], 'relay-home'), null)
  assert.equal(defaultRoutineReviewer([reviewer], 'external'), null)
  call(admin, '/agents/dot-review/disable', {})
  assert.equal(make(admin).reviewPlan.to, null)
  assert.equal(make(dot).reviewPlan.to, null)
  assert.throws(() => make(dot, { reviewer: 'dot-review' }))
  assert.throws(() => make(admin, { reviewLevel: 'oversight' }))
})
