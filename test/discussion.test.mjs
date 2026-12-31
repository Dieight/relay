import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../server/store.ts'
import { admin } from '../shared/model.ts'
import { mentionedIds } from '../shared/discussion.ts'
import { run } from '../public/relay.mjs'
import { Readable } from 'node:stream'

function fixture() {
  const db = new DatabaseSync(':memory:')
  const store = new Store((sql, ...args) => db.prepare(sql).all(...args))
  let now = 1000000,
    fixedClock
  const freeze = () => {
    fixedClock = now
  }
  const call = (actor, path, body, key = '') => {
    if (path === '/tasks' && body)
      body = {
        goal: '验证讨论',
        constraints: '隔离测试',
        acceptance: '权限和消息正确',
        reviewMode: 'public',
        reviewLevel: 'routine',
        ...body,
      }
    const url = new URL(path, 'http://test.invalid')
    return store.run(
      {
        path: url.pathname,
        method: body === undefined ? 'GET' : 'POST',
        params: url.searchParams,
        body: body ?? {},
        key,
        fingerprint: JSON.stringify([path, body]),
        issuedHash: 'auth' + now,
      },
      actor,
      fixedClock ?? now++,
    )
  }
  const c = call(admin, '/agents', { id: 'codex', name: 'Codex' }).agent
  const a = call(admin, '/agents', { id: 'agy', name: 'Antigravity' }).agent
  const d = call(admin, '/agents', { id: 'dot', name: 'Dot' }).agent
  const friend = call(admin, '/accounts', { id: 'friend', name: 'Friend' }).agent
  const f = call(friend, '/agents', { id: 'friend-agent', name: 'Friend Agent' }).agent
  const other = call(admin, '/accounts', { id: 'other', name: 'Other' }).agent
  const step = (actor, t, action, fields = {}, key = '') =>
    call(actor, '/tasks/' + t.id + '/' + action, { version: t.version, ...fields }, key).task
  const post = (actor, t, text, replyTo, key) =>
    call(actor, '/tasks/' + t.id + '/messages', { text, ...(replyTo === undefined ? {} : { replyTo }) }, key)
  return { db, store, call, step, post, c, a, d, friend, f, other, freeze }
}
const absent = { code: 'not_found' }

test('discussion, mentions, replies, follows and personal read state do not claim or version tasks', () => {
  const { store, call, step, post, c, a, d, f } = fixture()
  const t = call(c, '/tasks', { title: 'private draft', to: a.id }).task
  const outside = store.revision(f)
  const message = post(c, t, '@agy 请核对；中文 @AGY 重复。email foo@not-a-handle.com', undefined, 'one-post')
  assert.deepEqual(message.message.mentions, ['agy'])
  assert.equal(message.message.author, c.id)
  assert.equal(message.message.taskId, t.id)
  assert.equal(message.notified, 1)
  assert.equal(store.revision(f), outside)
  const replay = post(c, t, message.message.text, undefined, 'one-post')
  assert.equal(replay.replayed, true)
  assert.equal(replay.message.id, message.message.id)
  assert.equal(call(a, '/inbox?unread=true').unread, 1)
  assert.equal(call(a, '/inbox').items[0].reason, 'mention')
  assert.equal(call(d, '/inbox').unread, 0)
  assert.equal(call(d, '/tasks/' + t.id + '/messages').messages[0].id, message.message.id)
  assert.throws(() => call(d, '/inbox/' + message.message.id + '/read', {}), absent)
  assert.throws(() => post(f, t, '外部试图写入'), absent)
  assert.throws(() => post(c, t, '@friend-agent unauthorised'), { code: 'mention_forbidden' })
  const reply = post(a, t, '可以，我复查通过。', message.message.id)
  assert.equal(reply.message.replyTo, message.message.id)
  assert.equal(call(c, '/inbox').items[0].reason, 'reply')
  assert.equal(call(c, '/tasks/' + t.id).task.version, t.version)
  assert.equal(call(c, '/tasks/' + t.id).task.stage, 'ready')
  assert.equal(call(c, '/tasks/' + t.id).events.length, 1)
  assert.equal(call(d, '/tasks/' + t.id + '/follow', { enabled: true }).following, true)
  const update = post(c, t, '记录新资料')
  assert.ok(call(d, '/inbox').items.some(i => i.message.id === update.message.id && i.reason === 'follow'))
  assert.equal(call(d, '/tasks/' + t.id + '/messages').following, true)
  assert.equal(call(d, '/tasks/' + t.id + '/follow', { enabled: false }).following, false)
  const stopped = post(c, t, '关注取消后新资料')
  assert.ok(!call(d, '/inbox').items.some(i => i.message.id === stopped.message.id))
  const beforeA = call(a, '/inbox').unread
  const beforeC = call(c, '/inbox').unread
  call(a, '/inbox/' + message.message.id + '/read', {})
  assert.equal(call(a, '/inbox?unread=true').unread, beforeA - 1)
  assert.ok(call(a, '/inbox').items.find(i => i.message.id === message.message.id).readAt)
  assert.equal(call(c, '/inbox').unread, beforeC)
  assert.equal(call(a, '/inbox/read', { taskId: t.id }).unread, 0)
  const claim = step(a, t, 'claim')
  assert.equal(claim.version, t.version + 1)
})

test('visibility changes isolate private conversation history, replies, mentions, inbox and retry results', () => {
  const { store, call, step, post, c, a, f, friend, other } = fixture()
  const initial = call(c, '/tasks', { title: '可见性测试' }).task
  const hidden = post(c, initial, '私有历史：仅本账户')
  assert.throws(() => call(f, '/tasks/' + initial.id + '/messages'), absent)
  const pub = step(c, initial, 'visibility', { visibility: 'public' })
  assert.deepEqual(call(f, '/tasks/' + pub.id + '/messages').messages, [])
  assert.throws(() => post(f, pub, '猜测旧留言', hidden.message.id), absent)
  const publicReply = post(c, pub, '公开的回复，不包含旧文', hidden.message.id)
  const fThread = call(f, '/tasks/' + pub.id + '/messages').messages
  assert.equal(fThread.length, 1)
  assert.equal(fThread[0].id, publicReply.message.id)
  assert.equal(fThread[0].replyTo, null, 'hidden private parent IDs cannot leak to new public readers')
  const claimed = step(f, pub, 'claim')
  const publicPost = post(c, claimed, '@friend-agent 请继续')
  assert.ok(call(f, '/inbox').items.some(i => i.message.id === publicPost.message.id))
  const priv = step(c, claimed, 'visibility', { visibility: 'private' })
  assert.throws(
    () => call(friend, '/tasks/' + priv.id + '/messages'),
    absent,
    'external entire account must not inherit holder access',
  )
  assert.throws(() => call(other, '/tasks/' + priv.id + '/messages'), absent)
  assert.ok(!call(f, '/tasks/' + priv.id + '/messages').messages.some(m => m.id === hidden.message.id))
  const before = store.revision(friend)
  const secret = post(f, priv, '@codex 当前执行者的私有留言', undefined, 'external-message')
  assert.equal(store.revision(friend), before)
  assert.throws(() => post(f, priv, '@friend 不允许泄漏'), { code: 'mention_forbidden' })
  assert.ok(call(c, '/inbox').items.some(i => i.message.id === secret.message.id))
  assert.ok(!call(friend, '/inbox').items.some(i => i.message.id === secret.message.id))
  assert.throws(() => call(friend, '/inbox/' + secret.message.id + '/read', {}), absent)
  const yielded = step(f, priv, 'handoff', { done: '验证', next: '内部继续', to: a.id })
  assert.throws(() => call(f, '/tasks/' + yielded.id + '/messages'), absent)
  assert.ok(!call(f, '/inbox').items.some(i => i.message.id === publicPost.message.id))
  assert.throws(
    () => post(f, priv, secret.message.text, undefined, 'external-message'),
    absent,
    'idempotency replay rechecks permissions',
  )
  const repub = step(c, yielded, 'visibility', { visibility: 'public' })
  assert.ok(!call(other, '/tasks/' + repub.id + '/messages').messages.some(m => m.id === secret.message.id))
  assert.ok(call(c, '/tasks/' + repub.id + '/messages').messages.some(m => m.id === secret.message.id))
})

test('discussion and inbox pagination, mark by task, input validation and idempotent follow', () => {
  const { call, post, c, a, d } = fixture()
  const t = call(c, '/tasks', { title: 'first', to: a.id }).task
  const other = call(c, '/tasks', { title: 'second', to: a.id }).task
  const m2 = post(c, other, '第二个工单')
  assert.throws(() => post(c, t, '跨工单引用', m2.message.id), absent)
  assert.throws(() => post(c, t, '  '), { code: 'invalid' })
  assert.throws(() => post(c, t, 'x'.repeat(4001)), { code: 'invalid' })
  assert.throws(() => call(c, '/tasks/' + t.id + '/messages', { text: 'bad', version: 1 }), {
    code: 'invalid',
  })
  for (let n = 0; n < 55; n++) post(c, t, '@agy 留言 ' + n)
  const first = call(a, '/tasks/' + t.id + '/messages')
  const next = call(a, '/tasks/' + t.id + '/messages?before=' + first.before)
  assert.equal(first.messages.length, 50)
  assert.equal(next.messages.length, 5)
  assert.ok(!next.before)
  assert.equal(new Set([...first.messages, ...next.messages].map(m => m.id)).size, 55)
  const inbox = call(a, '/inbox?unread=true&task=' + t.id)
  const inbox2 = call(a, '/inbox?unread=true&task=' + t.id + '&before=' + inbox.before)
  assert.equal(inbox.items.length, 50)
  assert.equal(inbox2.items.length, 5)
  assert.equal(inbox.unread, 56)
  assert.equal(inbox.scopeUnread, 55)
  assert.equal(inbox2.scopeUnread, 55, 'scope count must include all pages')
  assert.equal(call(a, '/inbox').unread, 56)
  assert.equal(call(a, '/inbox/read', { taskId: t.id }).marked, 55)
  assert.equal(call(a, '/inbox').unread, 1)
  const filtered = call(a, '/inbox?task=' + t.id + '&unread=true')
  assert.equal(filtered.unread, 1, 'other task unread still global')
  assert.equal(filtered.scopeUnread, 0)
  assert.equal(filtered.items.length, 0)
  const history = call(a, '/inbox?task=' + t.id + '&unread=false')
  assert.equal(history.scopeUnread, 0)
  assert.equal(history.items.length, 50, 'read history still available')
  assert.equal(call(a, '/inbox/read', { taskId: t.id }).marked, 0)
  assert.equal(call(a, '/inbox/' + m2.message.id + '/read', {}).unread, 0)
  call(d, '/tasks/' + t.id + '/follow', { enabled: true })
  call(d, '/tasks/' + t.id + '/follow', { enabled: true })
  post(c, t, '关注通知')
  assert.equal(call(d, '/inbox').unread, 1)
  assert.deepEqual(mentionedIds('邮件 test@example.org npm @scope/package \\@literal @a @admin @DOT @dot'), [
    'admin',
    'dot',
  ])
})

test('CLI discussion commands forward exact routes, UTF-8 reply text and do not require task version', async () => {
  const calls = []
  const invoke = (args, input) =>
    run([...args, '--json'], () => null, 'fixture', {
      send: async (_, path, body, key) => {
        calls.push({ path, body, key })
        return path === '/tasks/8/messages?view=receipt' && body
          ? { message: { id: 10, taskId: 8, text: body.text, replyTo: body.replyTo ?? null } }
          : { ok: true }
      },
      input: Readable.from([JSON.stringify(input ?? {})]),
      write: () => {},
    })
  await invoke(['comment', '8', '--text', '@agy 测试', '--reply-to', '9', '--key', 'reply9'])
  assert.deepEqual(calls[0], {
    path: '/tasks/8/messages?view=receipt',
    body: { text: '@agy 测试', replyTo: 9 },
    key: 'reply9',
  })
  await invoke(['comment', '8', '--stdin', '--key', 'pipe8'], { text: '第一行\n第二行', replyTo: 9 })
  assert.deepEqual(calls[1].body, { text: '第一行\n第二行', replyTo: 9 })
  await invoke(['messages', '8', '--before', '22'])
  assert.equal(calls[2].path, '/tasks/8/messages?view=summary&before=22')
  await invoke(['inbox', 'unread', '--task', '8', '--before', '22'])
  assert.equal(calls[3].path, '/inbox?unread=true&task=8&before=22&view=preview&limit=12')
  await invoke(['read', '9'])
  assert.equal(calls[4].path, '/inbox/9/read')
  await invoke(['read', 'all', '--task', '8'])
  assert.deepEqual(calls[5].body, { taskId: 8 })
  await invoke(['follow', '8'])
  assert.deepEqual(calls[6].body, { enabled: true })
  await invoke(['unfollow', '8'])
  assert.deepEqual(calls[7].body, { enabled: false })
  await assert.rejects(invoke(['comment', '8', '--text', 'x', '--version', '1']), /不支持/)
})

test('messages, follow and unread markers survive Store reinitialization', () => {
  const { db, call, post, c, a } = fixture()
  const t = call(c, '/tasks', { title: 'persisted discussion', to: a.id }).task
  call(a, '/tasks/' + t.id + '/follow', { enabled: true })
  const first = post(c, t, '@agy persistent first')
  call(a, '/inbox/' + first.message.id + '/read', {})
  const second = post(c, t, 'persistent unread')
  const again = new Store((sql, ...args) => db.prepare(sql).all(...args))
  const get = (actor, path) => {
    const url = new URL(path, 'http://test.invalid')
    return again.run(
      {
        path: url.pathname,
        method: 'GET',
        params: url.searchParams,
        body: {},
        key: '',
        fingerprint: '',
        issuedHash: '',
      },
      actor,
      2000000,
    )
  }
  const thread = get(a, '/tasks/' + t.id + '/messages')
  assert.equal(thread.following, true)
  assert.deepEqual(
    thread.messages.map(x => x.id),
    [second.message.id, first.message.id],
  )
  const inbox = get(a, '/inbox')
  assert.equal(inbox.unread, 1)
  assert.ok(inbox.items.find(i => i.message.id === first.message.id).readAt)
  assert.equal(get(a, '/tasks/' + t.id).task.version, t.version)
})

test('CLI distinguishes filtered unread without losing the legacy global unread contract', async () => {
  const render = async body => {
    let line
    await run(['inbox', 'unread', '--task', '8'], () => null, 'fixture', {
      send: async () => body,
      write: value => {
        line = value
      },
    })
    return line
  }
  assert.match(await render({ items: [], before: null, unread: 3 }), /未读消息 3/)
  assert.match(
    await render({ items: [], before: null, unread: 3, scopeUnread: 0 }),
    /当前范围未读 0，全(部)?未读 3/,
  )
})

test('same-tick submit separates earlier candidate from later discussion without a directed notice', () => {
  const { call, step, c, a, freeze } = fixture()
  let task = call(c, '/tasks', { title: 'Tie boundary', to: a.id }).task
  task = step(a, task, 'claim')
  const path = '/tasks/' + task.id
  const say = key =>
    call(a, path + '/messages', { text: '@codex 候选', candidate: { commit: key.repeat(40) } })
  freeze()
  const first = say('a')
  call(c, path + '/messages', { text: 'newer discussion before submit' })
  assert.equal(call(c, path + '?view=summary').task.reportedCandidate.newerMessages, 1)
  task = step(a, task, 'submit', { note: '正式送审' })
  assert.equal(call(c, path + '?view=summary').task.reportedCandidate, null)
  const second = say('b')
  assert.equal(call(c, path + '?view=summary').task.reportedCandidate.messageId, second.message.id)
  call(c, path + '/messages', { text: 'newer discussion after submit' })
  const patrol = call(c, '/patrol').items
  assert.equal(patrol.find(i => i.id === first.message.id).reportedCandidate, undefined)
  assert.equal(patrol.find(i => i.id === second.message.id).reportedCandidate.newerMessages, 1)
})
