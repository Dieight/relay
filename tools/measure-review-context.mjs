// Offline only. Pass an authorized directory containing relay-show-full.json and relay-messages-full.json.
// Store/CLI use an in-memory SQLite replica. Only sizes, IDs and status flags are printed; no live requests.
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Store } from '../server/store.ts'
import { run } from '../public/relay.mjs'
const dir = process.argv[2]
if (!dir) throw Error('提供包含同一工单 show/messages 快照的已授权目录')
const read = name => JSON.parse(readFileSync(join(dir, name), 'utf8').replace(/^\uFEFF/, ''))
const snapshot = read('relay-show-full.json'),
  thread = read('relay-messages-full.json')
const { task } = snapshot
const actor = task.review?.to
if (!actor || !Array.isArray(thread.messages) || thread.messages.some(m => m.taskId !== task.id || m.system))
  throw Error('需要同工单、指定审核员的真实讨论快照')
const db = new DatabaseSync(':memory:')
try {
  const q = (sql, ...p) => db.prepare(sql).all(...p),
    store = new Store(q)
  const me = {
    id: actor,
    name: actor,
    active: true,
    createdAt: 1,
    role: 'reviewer',
    accountId: task.accountId ?? 'relay-home',
  }
  q(
    'INSERT INTO tasks(id,stage,archived,updated,doc) VALUES(?,?,?,?,?)',
    task.id,
    task.stage,
    Number(task.archived),
    task.updatedAt,
    JSON.stringify(task),
  )
  for (const m of thread.messages) {
    q(
      'INSERT INTO discussion_messages(id,task,author,created,text,visibility,account,audience,mentions,reply,candidate) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      m.id,
      m.taskId,
      m.author,
      m.createdAt,
      m.text,
      m.visibility,
      task.accountId ?? 'relay-home',
      JSON.stringify([actor]),
      JSON.stringify(m.mentions ?? []),
      m.replyTo ?? null,
      m.candidate ? JSON.stringify(m.candidate) : null,
    )
  }
  const readCli = async args => {
    let out
    await run([...args, '--json'], () => actor, 'reviewer', {
      actor,
      write: s => (out = s),
      send: async (_, path, body) => {
        if (body !== undefined) throw Error('只读测量')
        const u = new URL(path, 'http://offline.invalid')
        return store.read(
          {
            path: u.pathname,
            method: 'GET',
            params: u.searchParams,
            body: {},
            key: '',
            fingerprint: '',
            issuedHash: '',
          },
          me,
          task.updatedAt,
        )
      },
    })
    return out
  }
  const compact = await readCli(['show', String(task.id)]),
    current = JSON.parse(compact).task
  const msg = await readCli(['messages', String(task.id)]),
    page = JSON.parse(msg),
    full = await readCli(['messages', String(task.id), '--full'])
  const exact = current.reportedCandidate
    ? await readCli(['message', String(current.reportedCandidate.messageId), '--full'])
    : null
  const same = (m, sub) => !!m && sub.message.text === m.text
  console.log(
    JSON.stringify({
      task: task.id,
      version: task.version,
      reviewRound: current.formalReview?.round,
      formalSource: current.formalReview?.source,
      formalCommitPrefix: current.formalReview?.commit?.slice(0, 7),
      reportedMessageId: current.reportedCandidate?.messageId,
      reportedCommitPrefix: current.reportedCandidate?.commit?.slice(0, 7),
      grantRemaining: current.continuation?.remaining,
      fullShowBytes: Buffer.byteLength(JSON.stringify(snapshot)),
      compactShowBytes: Buffer.byteLength(compact),
      fullDiscussionBytes: Buffer.byteLength(full),
      compactDiscussionBytes: Buffer.byteLength(msg),
      exactBytes: exact ? Buffer.byteLength(exact) : null,
      exactBodyMatches: exact
        ? same(
            thread.messages.find(m => m.id === current.reportedCandidate?.messageId),
            JSON.parse(exact),
          )
        : null,
      fullMessageCount: thread.messages.length,
      compactMessageCount: page.messages.length,
      more: !!page.before,
    }),
  )
} finally {
  db.close()
}
