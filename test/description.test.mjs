import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../server/store.ts'
import { admin, changeTask, createTask } from '../shared/model.ts'
import {
  descriptionKeys,
  formatSections,
  legacySections,
  sectionLimit,
  promptLimit,
} from '../shared/description.ts'

const sections = { goal: '找到入口', constraints: '不改生产\n保留设定', acceptance: '可以验证结果' }
const me = { ...admin, id: 'holder', name: '执行者', role: 'agent' }
const all = [admin, me]
const create = data => createTask(1, { title: '中文标题', ...data }, admin, all, 1)
const edit = (task, data) => changeTask(task, 'edit', { version: task.version, ...data }, admin, all, 2)

test('three distinct sections are required; an unstructured brief or prompt cannot substitute', () => {
  for (const bad of [undefined, null, '', ' \r\n\t', [], 7, 'x'.repeat(sectionLimit + 1)]) {
    for (const key of descriptionKeys)
      assert.throws(() => create({ ...sections, [key]: bad }), { code: 'invalid' })
  }
  assert.throws(() => create({ fullPrompt: '有原文但没有三段' }), /goal.*constraints.*acceptance/)
  assert.throws(() => create({ brief: formatSections(sections) }), /只读/)
  assert.throws(() => create({ ...sections, legacyBrief: '换掉原件' }), /只读/)
  assert.throws(() => create({ ...sections, fullPrompt: 2 }), /必须是文本/)
  assert.throws(() => create({ ...sections, fullPrompt: ' '.repeat(promptLimit + 1) }), /最多/)
  assert.equal(create(sections).fullPrompt, '')
})
test('partial edits keep untouched fields, optional source text is exact and can be explicitly cleared', () => {
  const fullPrompt = '  原始  \r\n    文本\n"原样"\t \n'
  const initial = create({ ...sections, fullPrompt })
  assert.equal(initial.fullPrompt, fullPrompt)
  assert.equal(initial.brief, formatSections(sections))
  const edited = edit(initial, { constraints: '只在本地，换行\n仍保留' })
  assert.equal(edited.goal, sections.goal)
  assert.equal(edited.acceptance, sections.acceptance)
  assert.equal(edited.fullPrompt, fullPrompt)
  assert.match(edited.brief, /只在本地，换行\n仍保留/)
  assert.equal(edit(edited, { fullPrompt: '' }).fullPrompt, '')
  assert.throws(() => edit(edited, { goal: ' ' }), /目标/)
  assert.throws(() => edit(edited, { acceptance: null }), /验收结果/)
})

test('legacy prefill recognizes only unambiguous headings, never supplies a source prompt', () => {
  assert.deepEqual(legacySections(formatSections(sections).replaceAll('\n', '\r\n')), sections)
  for (const brief of [
    '取回原始详情',
    '目标：鸡\n验收结果：乙',
    '说明\n' + formatSections(sections),
    formatSections(sections) + '\n目标：第二个',
    '目标：\n边界条件：边\n验收结果：验',
  ]) {
    assert.equal(legacySections(brief), undefined)
  }
})

test('existing persisted JSON and version survive reads, metadata edits and actual handoff; migration saves original once', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const store = new Store((sql, ...args) => db.prepare(sql).all(...args))
    const original = '第一段旧行\r\n  CODE: x < 3  \r\n并非三项要求'
    const legacy = {
      id: 7,
      version: 4,
      title: '真实旧格式样本',
      brief: original,
      project: 'test',
      priority: 'normal',
      stage: 'ready',
      owner: null,
      target: null,
      author: 'admin',
      progress: 0,
      note: '',
      handoff: null,
      createdAt: 1,
      updatedAt: 2,
      archived: false,
    }
    store.sql(
      'INSERT INTO tasks(id,stage,archived,updated,doc) VALUES(7,?,0,2,?)',
      legacy.stage,
      JSON.stringify(legacy),
    )
    const run = (actor, path, body) =>
      store.run(
        {
          path,
          method: body ? 'POST' : 'GET',
          body: body ?? {},
          params: new URLSearchParams(),
          key: '',
          issuedHash: '',
          fingerprint: '',
        },
        actor,
        3,
      )
    assert.deepEqual(run(admin, '/tasks/7').task, {
      ...legacy,
      accountId: 'relay-home',
      visibility: 'private',
    })
    assert.equal(JSON.parse(db.prepare('SELECT doc FROM tasks WHERE id=7').get().doc).brief, original)
    assert.equal(store.revision(), 0)
    const renamed = run(admin, '/tasks/7/edit', { version: 4, title: '旧档新名' }).task
    assert.equal(renamed.brief, original)
    assert.equal(renamed.goal, undefined)
    const claimed = run(me, '/tasks/7/claim', { version: renamed.version }).task
    const hand = run(me, '/tasks/7/handoff', { version: claimed.version, done: '准备好', next: '接手' }).task
    assert.equal(hand.brief, original)
    assert.throws(
      () => run(admin, '/tasks/7/edit', { version: hand.version, goal: '不完整' }),
      /constraints.*acceptance/,
    )
    assert.equal(run(admin, '/tasks/7').task.version, hand.version)
    const migrated = run(admin, '/tasks/7/edit', { version: hand.version, ...sections }).task
    assert.equal(migrated.legacyBrief, original)
    assert.equal(migrated.fullPrompt, '')
    assert.equal(migrated.brief, formatSections(sections))
    assert.deepEqual(migrated.handoff, hand.handoff)
    assert.equal(edit(migrated, { goal: '后续明确的新目标' }).legacyBrief, original)
    assert.equal(run(admin, '/tasks/7').events.filter(e => e.kind === 'handoff').length, 1)
  } finally {
    db.close()
  }
})
