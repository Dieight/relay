import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { fixture } from './wake-fixture.mjs'
import { run } from '../public/relay.mjs'
const workflow = { structured: true },
  product = 'b'.repeat(64)
const check = (
  name,
  status,
  dig = 'c',
  scope = name + ' actual behavior',
  paths = [name + '.test.mjs', 'product.html'],
) => ({
  name,
  status,
  result: name + ' observed ' + status,
  scope,
  inputs: paths
    .map(path => ({ path, sha256: path === 'product.html' ? product : dig.repeat(64) }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
})
const evidence = (id, checks) => ({
  commit: id.repeat(40),
  artifactHash: product,
  scope: 'complete product test scope',
  checks,
})
const finding = (key = 'failed-check') => [
  { key, category: 'test_blocker', note: 'actual test did not pass' },
]
async function setup(t, extra = {}) {
  const f = await fixture()
  t.after(() => f.mf.dispose())
  let task = await f.active('codex', { workflow, ...extra })
  const change = (actor, action, body, key) =>
    f
      .call(actor, '/tasks/' + task.id + '/' + action, { version: task.version, ...body }, key)
      .then(r => (task = r.task))
  const view = () => task
  const submit = (e, more = {}) =>
    change('codex', 'submit', {
      note: 'actual evidence',
      evidence: e,
      diagnosis: 'actual repeated issue reviewed',
      ...more,
    })
  const reject = (v, more = {}) =>
    change('dot-review', 'revise', { note: 'test failed', verification: v, findings: finding(), ...more })
  const approve = (v, more = {}) =>
    change('dot-review', 'approve', {
      note: 'independent actual checks',
      verification: v,
      findings: [],
      ...more,
    })
  return { f, change, view, submit, reject, approve }
}
const denied = (p, code) => assert.rejects(p, e => e.code === code)

test('failed and not-run checks persist even when later rounds omit, rename, narrow, edit, or aggregate unrelated checks', async t => {
  const s = await setup(t, { workflow: { structured: true, experience: { method: 'preview', to: 'admin' } } })
  const original = check('accessibility', 'failed', 'd', 'keyboard AND screen reader', [
    'accessibility.test.mjs',
    'product.html',
    'reader.js',
  ])
  const notrun = check('network', 'not_run', 'e')
  const a = evidence('a', [check('layout', 'passed'), original, notrun])
  const entry = { experienceEntry: 'http://localhost:8797/demo' }
  await s.submit(a, entry)
  await s.reject(a)
  const obligations = s.view().reviewObligations
  assert.deepEqual(
    obligations.map(o => o.name),
    ['accessibility', 'network'],
  )
  const id = obligations[0].id
  await s.change('admin', 'edit', { goal: 'Same intended accessibility outcome, updated description' })
  assert.equal(s.view().reviewObligations[0].id, id)
  const narrowed = check('accessibility', 'passed', 'f', 'keyboard only', [
    'accessibility.test.mjs',
    'product.html',
  ])
  const b = evidence('d', [check('layout', 'passed'), narrowed])
  await s.submit(b, entry)
  await denied(s.approve(b), 'obligation_unresolved')
  assert.equal(s.view().stage, 'review')
  await s.reject(
    { ...b, checks: [check('layout', 'passed'), { ...narrowed, status: 'failed' }] },
    { findings: finding('new-key') },
  )
  assert.ok(s.view().reviewObligations.some(o => o.id === id))
  assert.ok(s.view().reviewObligations.some(o => o.name === 'network'))
  const renamed = check('a11y', 'passed', 'f', 'keyboard AND screen reader', [
    'a11y.test.mjs',
    'product.html',
  ])
  const c = evidence('e', [check('layout', 'passed'), renamed])
  await s.submit(c, entry)
  await denied(s.approve(c), 'obligation_unresolved')
  // Independent fresh verification of the old scope, including old paths and previously not-run check, is required.
  const full = {
    ...c,
    checks: [
      ...c.checks,
      { ...original, status: 'passed', result: 'original complete scope independently retested' },
      { ...notrun, status: 'passed', result: 'network actual test ran and passed' },
      { ...narrowed, status: 'passed' },
    ],
  }
  // Same-name check cannot cover two scope versions simultaneously; full original scope plus old narrower obligation requires explicit scope authorization or re-submit under that original scope.
  await denied(
    s.approve({ ...full, checks: full.checks.filter(x => x !== full.checks.at(-1)) }),
    'obligation_unresolved',
  )
  assert.equal(s.view().reviewPhase, 'technical')
})

test('only explicit current user scope authorization plus independent confirmation can retire or replace an old obligation', async t => {
  const s = await setup(t)
  const old = check('old-accessibility', 'failed', 'd', 'keyboard and screen reader')
  const a = evidence('a', [check('layout', 'passed'), old])
  await s.submit(a)
  await s.reject(a)
  const id = s.view().reviewObligations[0].id,
    auth = {
      obligationId: id,
      enabled: true,
      replacement: 'new-accessibility',
      scopeReason: 'User explicitly approves equivalent renamed test with new scope',
      confirmScope: true,
    }
  await denied(s.change('codex', 'scopeauthorize', auth), 'scope_authority')
  await denied(s.change('admin', 'scopeauthorize', { ...auth, confirmScope: false }), 'invalid')
  const noReplacement = { ...auth }
  delete noReplacement.replacement
  await denied(s.change('admin', 'scopeauthorize', noReplacement), 'invalid')
  // Real CLI JSON envelope and receipt for authorization.
  let receipt
  await run(['scopeauthorize', String(s.view().id), '--stdin', '--json', '--full'], () => 'admin', 'test', {
    input: Readable.from([JSON.stringify({ version: s.view().version, ...auth })]),
    send: s.f.call,
    write: x => (receipt = JSON.parse(x)),
  })
  assert.equal(receipt.task.reviewScopeGrants[0].replacement, 'new-accessibility')
  // Refresh local helper via actual current version; a stale version cannot silently mutate.
  let task = receipt.task
  const act = (who, action, b) =>
    s.f
      .call(who, '/tasks/' + task.id + '/' + action, { version: task.version, ...b })
      .then(r => (task = r.task))
  await act('admin', 'edit', { goal: 'Updated user-approved goal' })
  assert.equal(task.reviewScopeGrants.length, 0)
  assert.equal(task.reviewObligations[0].id, id)
  await act('admin', 'scopeauthorize', auth)
  const e = evidence('d', [
    check('layout', 'passed'),
    check('new-accessibility', 'passed', 'f', 'replacement scope'),
  ])
  await act('codex', 'submit', { note: 'explicit new test', evidence: e })
  const pass = { note: 'reviewed new tests', verification: e, findings: [] }
  await denied(act('dot-review', 'approve', pass), 'obligation_unresolved')
  await denied(
    act('dot-review', 'approve', { ...pass, scopeResolutions: [{ id: 'fake', reason: 'invalid' }] }),
    'obligation_stale',
  )
  await denied(
    act('dot-review', 'approve', {
      ...pass,
      verification: { ...e, checks: [e.checks[0]] },
      scopeResolutions: [{ id, reason: 'not actually retested replacement' }],
    }),
    'evidence_coverage',
  )
  let result
  await run(['approve', String(task.id), '--stdin', '--json', '--full'], () => 'dot-review', 'test', {
    input: Readable.from([
      JSON.stringify({
        ...pass,
        version: task.version,
        scopeResolutions: [
          { id, reason: 'independently compared original user requirement and tested replacement scope' },
        ],
      }),
    ]),
    send: s.f.call,
    write: x => (result = JSON.parse(x)),
  })
  task = result.task
  assert.equal(task.stage, 'done')
  assert.equal(task.review.obligationResolutions[0].kind, 'scope_change')
  assert.equal(task.review.obligationResolutions[0].authorization.by, 'admin')
  assert.equal(task.review.obligationResolutions[0].check.name, 'new-accessibility')
  assert.deepEqual(task.reviewObligations, [])
  const events = (await s.f.call('admin', '/tasks/' + task.id)).events
  assert.ok(events.some(e => e.kind === 'scopeauthorize' && e.reviewScopeGrants.some(g => g.id === id)))
  assert.ok(events.find(e => e.kind === 'approve').obligationResolutions.some(r => r.obligation.id === id))
})

test('independent review-only failure survives missing executor checklist; actual same-scope reviewer check resolves without scope waiver', async t => {
  const s = await setup(t)
  const a = {
    commit: 'a'.repeat(40),
    artifactHash: product,
    scope: 'delivery',
    checks: [{ name: 'build', status: 'passed', result: 'build passed' }],
  }
  await s.submit(a)
  const fail = {
    ...a,
    scope: 'independent behavior',
    checks: [{ name: 'runtime independent', status: 'failed', result: 'real runtime failure' }],
  }
  await s.reject(fail)
  await s.submit({ ...a, commit: 'd'.repeat(40) })
  const b = {
    ...a,
    commit: 'd'.repeat(40),
    scope: 'independent behavior',
    checks: [{ name: 'build', status: 'passed', result: 'build passed' }],
  }
  await denied(s.approve(b), 'obligation_unresolved')
  const done = await s.approve({
    ...b,
    checks: [
      ...b.checks,
      { name: 'runtime independent', status: 'passed', result: 'actual same scope runtime recheck' },
    ],
  })
  assert.equal(done.stage, 'done')
  assert.equal(done.review.obligationResolutions[0].kind, 'verified')
})

test('real three Git commits keep verified source and full confirmation chain while reopening remaining accessibility test', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-r3-sample-'))
  const child = (cmd, args, allowFail = false) => {
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const r = spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', windowsHide: true, env })
    if (!allowFail) assert.equal(r.status, 0, r.stderr)
    return r
  }
  const git = (...a) => child('git', a).stdout.trim(),
    save = (p, x) => writeFileSync(join(dir, p), x),
    hash = p =>
      createHash('sha256')
        .update(readFileSync(join(dir, p)))
        .digest('hex')
  git('init', '-q')
  save('product.html', '<button aria-label="Start">Start</button>\n')
  const script = (name, expected) =>
    'import test from "node:test"; import assert from "node:assert/strict"; import {readFileSync} from "node:fs";test(' +
    JSON.stringify(name) +
    ',()=>assert.ok(readFileSync("product.html","utf8").includes(' +
    JSON.stringify(expected) +
    ')));\n'
  save('layout.test.mjs', script('layout', '<button'))
  save('label.test.mjs', script('label', '>Go<'))
  save('accessibility.test.mjs', script('accessibility', 'aria-label="Go"'))
  const names = ['layout', 'label', 'accessibility']
  const inspect = () => {
    git('add', '--', 'product.html', ...names.map(n => n + '.test.mjs'))
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@local.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'fixture',
    )
    return {
      commit: git('rev-parse', 'HEAD'),
      artifactHash: hash('product.html'),
      scope: 'actual UI smoke all three',
      checks: names.map(name => ({
        name,
        status:
          child(process.execPath, ['--test', name + '.test.mjs'], true).status === 0 ? 'passed' : 'failed',
        result: 'actual Node result',
        scope: name + ' independent product and test',
        inputs: [
          { path: name + '.test.mjs', sha256: hash(name + '.test.mjs') },
          { path: 'product.html', sha256: hash('product.html') },
        ],
      })),
    }
  }
  const a = inspect()
  save('label.test.mjs', script('label', '>Start<'))
  const b = inspect()
  save('accessibility.test.mjs', script('accessibility', 'aria-label="Start"'))
  const c = inspect()
  const changes = (x, y) =>
    git('diff', '--name-only', x.commit, y.commit)
      .split(/\r?\n/)
      .filter(Boolean)
      .map(path => ({
        path,
        before: x.checks.flatMap(k => k.inputs).find(i => i.path === path).sha256,
        after: y.checks.flatMap(k => k.inputs).find(i => i.path === path).sha256,
      }))
  assert.deepEqual(
    [a, b, c].map(e => e.checks.map(k => k.status)),
    [
      ['passed', 'failed', 'failed'],
      ['passed', 'passed', 'failed'],
      ['passed', 'passed', 'passed'],
    ],
  )
  assert.equal(a.artifactHash, c.artifactHash)
  const s = await setup(t)
  await s.submit(a)
  await s.reject(a, { findings: [...finding('label'), ...finding('accessibility')] })
  await s.submit(b)
  const bbody = {
    inheritChecks: ['layout'],
    confirmInputs: true,
    changes: changes(a, b),
    changeReview: 'actual Git diff and unchanged layout manifest',
  }
  await s.reject({ ...b, checks: b.checks.slice(1) }, { ...bbody, findings: finding('accessibility') })
  let task = s.view()
  assert.deepEqual(
    task.reviewObligations.map(o => o.name),
    ['accessibility'],
  )
  assert.equal(task.review.inheritedChecks[0].confirmations[0].commit, b.commit)
  const original = task.review.inheritedChecks[0]
  await s.submit(c)
  task = s.view()
  assert.deepEqual(
    task.review.reuseCandidates.map(x => [x.name, x.sourceRound]),
    [
      ['layout', 1],
      ['label', 2],
    ],
  )
  const layout = task.review.reuseCandidates[0]
  assert.equal(layout.verifiedBy, 'dot-review')
  assert.equal(layout.verifiedAt, original.verifiedAt)
  assert.equal(layout.baseCommit, b.commit)
  assert.equal(layout.commit, a.commit)
  assert.equal(layout.confirmations.length, 1)
  assert.equal(layout.confirmedBy, undefined)
  const body = {
    inheritChecks: ['layout', 'label'],
    confirmInputs: true,
    changes: changes(b, c),
    changeReview: 'actual current diff accessibility only and both old inputs unchanged',
  }
  await denied(
    s.approve({ ...c, checks: [c.checks[2]] }, { ...body, changes: changes(a, c) }),
    'evidence_stale',
  )
  task = await s.approve({ ...c, checks: [c.checks[2]] }, body)
  assert.equal(task.stage, 'done')
  assert.deepEqual(task.reviewObligations, [])
  const inherited = task.review.inheritedChecks[0]
  assert.deepEqual(
    inherited.confirmations.map(i => [i.round, i.fromCommit, i.commit]),
    [
      [2, a.commit, b.commit],
      [3, b.commit, c.commit],
    ],
  )
  assert.equal(inherited.verifiedBy, 'dot-review')
  assert.equal(inherited.sourceRound, 1)
  assert.equal(task.review.inheritedChecks[1].sourceRound, 2)
  assert.deepEqual(
    task.review.verification.checks.map(x => x.name),
    ['accessibility'],
  )
  const ev = (await s.f.call('admin', '/tasks/' + task.id)).events
  assert.equal(
    ev.find(e => e.reviewRound === 2 && e.kind === 'revise').inheritedChecks[0].changes[0].path,
    'label.test.mjs',
  )
  assert.equal(
    ev.find(e => e.reviewRound === 3 && e.kind === 'approve').inheritedChecks[0].confirmations.length,
    2,
  )
})

test('explicit retire remains pending until independent confirmation; revocation and wrong scope never silently approve', async t => {
  const s = await setup(t, {
      workflow: { structured: true, experience: { method: 'preview', to: 'admin' } },
    }),
    entry = { experienceEntry: 'http://localhost:8797/demo' }
  const a = evidence('a', [check('layout', 'passed'), check('obsolete', 'not_run', 'd')])
  await s.submit(a, entry)
  await s.reject(a)
  const id = s.view().reviewObligations[0].id
  const auth = {
    obligationId: id,
    enabled: true,
    replacement: '',
    scopeReason: 'User explicitly removes this obsolete check from agreed requirements',
    confirmScope: true,
  }
  await s.change('admin', 'scopeauthorize', auth)
  await s.change('admin', 'scopeauthorize', { obligationId: id, enabled: false })
  const b = evidence('d', [check('layout', 'passed')])
  await s.submit(b, entry)
  await denied(s.approve(b, { scopeResolutions: [{ id, reason: 'revoked permission' }] }), 'scope_authority')
  await s.reject(b, { findings: finding('old-check') })
  assert.equal(s.view().reviewObligations[0].id, id)
  await s.change('admin', 'scopeauthorize', auth)
  await s.submit(b, entry)
  await denied(s.approve(b), 'obligation_unresolved')
  const tech = await s.approve(b, {
    scopeResolutions: [
      {
        id,
        reason:
          'Independent reviewer inspected the explicitly approved change and checked remaining requirements',
      },
    ],
  })
  assert.equal(tech.stage, 'review')
  assert.equal(tech.reviewPhase, 'experience')
  assert.equal(tech.review.obligationResolutions[0].authorization.replacement, '')
  assert.equal(tech.review.obligationResolutions[0].kind, 'scope_change')
  assert.deepEqual(tech.reviewObligations, [])
})
