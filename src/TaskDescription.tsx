import { useState } from 'react'
import {
  descriptionKeys,
  formatSections,
  hasSections,
  legacySections,
  promptLimit,
  sectionLabels,
  sectionLimit,
} from '../shared/description'
import type { Task } from '../shared/model'
import './task-description.css'

const hints = {
  goal: '想达成什么，给谁使用？',
  constraints: '范围、限制和需要保留的行为是什么？',
  acceptance: '怎样观察或验证任务已经达成？',
}

function LegacyText({ value }: { value: string }) {
  return (
    <details className="desc-fold desc-legacy">
      <summary>旧版描述原文</summary>
      <p>{value || '这条旧任务没有填写描述。'}</p>
    </details>
  )
}
export function ReadDescription({ task }: { task: Task }) {
  const recorded = hasSections(task)
  // The four rollout tickets already have exact labels. Show those sections without rewriting a
  // record, bumping its version, or suggesting missing content in an unstructured legacy brief.
  const sections = recorded ? task : legacySections(task.brief)
  if (!sections)
    return (
      <section aria-label="旧版任务描述" className="task-description">
        <strong>旧版描述</strong>
        <p>{task.brief || '未填写描述。'}</p>
      </section>
    )
  return (
    <section aria-label="任务描述" className="task-description">
      {task.fullPrompt && (
        <details className="desc-fold">
          <summary>全量提示词</summary>
          <pre>{task.fullPrompt}</pre>
        </details>
      )}
      {descriptionKeys.map(key => (
        <div key={key}>
          <strong>{sectionLabels[key]}</strong>
          <p>{sections[key]}</p>
        </div>
      ))}
      {recorded ? (
        task.legacyBrief && <LegacyText value={task.legacyBrief} />
      ) : (
        <LegacyText value={task.brief} />
      )}
    </section>
  )
}

export function handoffDescription(task: Task) {
  const summary = hasSections(task) ? formatSections(task) : '旧版描述：' + (task.brief || '未填写')
  return [
    task.fullPrompt && '全量提示词\n' + task.fullPrompt,
    summary,
    task.legacyBrief &&
      task.legacyBrief.replace(/\r\n?/g, '\n') !== summary &&
      '旧版描述原文\n' + task.legacyBrief,
  ]
    .filter(Boolean)
    .join('\n\n')
}

export function DescriptionEditor({ task }: { task?: Task }) {
  const legacy = !!task && !hasSections(task)
  const [migrate, setMigrate] = useState(false)
  const values = legacy ? legacySections(task.brief) : task
  return (
    <>
      {legacy && (
        <>
          <LegacyText value={task.brief} />
          <label className="description-migrate">
            <input type="checkbox" checked={migrate} onChange={e => setMigrate(e.target.checked)} />
            补全为三段式描述
          </label>
          <p className="hint">
            {migrate
              ? '请核对并填写下面三项，保存后旧版原文仍可查看。'
              : '只改标题等信息时可以保留旧版描述；领取和交接不受影响。'}
          </p>
        </>
      )}
      {(!legacy || migrate) && (
        <>
          <details className="desc-fold desc-prompt">
            <summary>
              全量提示词 <em>可选</em>
            </summary>
            <label className="field">
              <span className="desc-sr">全量提示词（可选）</span>
              <textarea
                name="fullPrompt"
                maxLength={promptLimit}
                rows={4}
                defaultValue={task?.fullPrompt ?? ''}
                placeholder="如有原始提示词，可在此粘贴；没有就留空。"
              />
            </label>
          </details>
          {descriptionKeys.map(key => (
            <label className="field" key={key}>
              <span>
                {sectionLabels[key]}
                <em>必填</em>
              </span>
              <textarea
                name={key}
                required
                rows={2}
                maxLength={sectionLimit}
                placeholder={hints[key]}
                defaultValue={values?.[key] ?? ''}
              />
            </label>
          ))}
          {task?.legacyBrief && <LegacyText value={task.legacyBrief} />}
        </>
      )}
    </>
  )
}
