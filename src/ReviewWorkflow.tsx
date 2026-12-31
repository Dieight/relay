import { displayHandle } from '../shared/model'
import { useState } from 'react'
import { accountOf, accountManager, taskAccount, taskManager, type Input, type Task } from '../shared/model'
import {
  type ReviewEvidence,
  type ReviewFinding,
  type EvidenceCheck,
  type InheritedCheck,
} from '../shared/review-workflow'
import { useHub } from './context'
import {
  unresolvedObligations,
  type ObligationResolution,
  type ReviewObligation,
  type ScopeGrant,
} from '../shared/review-obligations'
import { Member, stamp } from './visuals'
import { revisionRound } from '../shared/work-status'
import { ExternalLink, CheckCircle2, AlertTriangle } from 'lucide-react'

export function WorkflowFields({ task, structured }: { task?: Task; structured?: boolean }) {
  const {
    board: { me, actors },
  } = useHub()
  const [localEnabled, setEnabled] = useState(!task || !!task.workflow)
  const enabled = structured ?? localEnabled
  const [method, setMethod] = useState(task?.workflow?.experience?.method ?? 'none')
  const account = task ? taskAccount(task) : accountOf(me)
  const choices = actors.filter(
    a =>
      a.active &&
      accountManager(a) &&
      accountOf(a) === account &&
      a.id !== task?.owner &&
      a.id !== task?.target,
  )
  const permitted = !task?.workflow || taskManager(task, me)
  if (task?.workflow && !permitted)
    return <p className="hint">已设结构化审核；体验审核安排仅账户管理员可调整。</p>
  return (
    <section className="review-form-panel">
      <strong>需要你体验吗？</strong>
      {structured === undefined && (
        <details open={task ? true : undefined}>
          <summary>技术审核设置 · 默认独立复核</summary>
          <label className="wake-check">
            <input
              type="checkbox"
              name="wfStructured"
              value="yes"
              checked={enabled}
              disabled={!!task?.workflow}
              onChange={e => setEnabled(e.target.checked)}
            />
            <span>
              结构化技术审核
              <br />
              <small>提交 commit / 产物、范围与实际测试；审核人独立复核。</small>
            </span>
          </label>
        </details>
      )}
      {task?.workflow && <input type="hidden" name="wfStructured" value="yes" />}
      {enabled && (
        <>
          <label className="field">
            <span>体验审核（可选）</span>
            <select name="wfMethod" value={method} onChange={e => setMethod(e.target.value)}>
              <option value="none">仅技术审核</option>
              <option value="preview">网页预览 · 由用户体验</option>
              <option value="hands_on">实机体验 · MOD / 客户端等</option>
            </select>
          </label>
          {method !== 'none' && (
            <label className="field">
              <span>指定体验用户</span>
              <select
                name="wfReviewer"
                required
                defaultValue={task?.workflow?.experience?.to ?? choices[0]?.id ?? ''}
              >
                <option value="">请选择用户</option>
                {choices.map(a => (
                  <option key={a.id} value={a.id}>
                    {a.name} (@{displayHandle(a.id)})
                  </option>
                ))}
              </select>
              <small>技术通过后才开放体验审核；两阶段均通过才完成。</small>
            </label>
          )}
        </>
      )}
    </section>
  )
}

type EditorCheck = EvidenceCheck & { inputText: string }
const emptyCheck: EditorCheck = { name: '', status: 'passed', result: '', inputText: '' }
const toEditor = (c: EvidenceCheck, verification = false): EditorCheck => ({
  ...c,
  ...(verification ? { status: 'passed' as const, result: '' } : {}),
  inputText: (c.inputs ?? []).map(i => i.sha256 + ' ' + i.path).join('\n'),
})
export function EvidenceEditor({
  prefix,
  prior,
  verification = false,
  artifactRequired = false,
}: {
  prefix: string
  prior?: ReviewEvidence
  verification?: boolean
  artifactRequired?: boolean
}) {
  const [checks, setChecks] = useState<EditorCheck[]>(
    verification && !prior?.checks.some(x => x.inputs)
      ? [{ ...emptyCheck }]
      : (prior?.checks?.map(x => toEditor(x, verification)) ?? [{ ...emptyCheck }]),
  )
  function update(i: number, key: keyof EditorCheck, value: string) {
    setChecks(xs => xs.map((x, n) => (n === i ? { ...x, [key]: value } : x)))
  }
  return (
    <section className="review-form-panel">
      <strong>{verification ? '独立核验凭证' : '交付证据'}</strong>
      <label className="field">
        <span>完整 Git commit</span>
        <input
          name={prefix + 'Commit'}
          defaultValue={prior?.commit ?? ''}
          readOnly={verification}
          maxLength={64}
          placeholder="40/64 位完整 SHA"
        />
      </label>
      <label className="field">
        <span>产物 SHA-256 {artifactRequired && <em>体验必填</em>}</span>
        <input
          name={prefix + 'Artifact'}
          defaultValue={prior?.artifactHash ?? ''}
          readOnly={verification}
          required={artifactRequired}
          maxLength={64}
          placeholder="64 位 SHA-256"
        />
      </label>
      <label className="field">
        <span>{verification ? '实际核验范围' : '变更范围'}</span>
        <textarea
          name={prefix + 'Scope'}
          required
          rows={2}
          maxLength={1800}
          defaultValue={verification ? '' : (prior?.scope ?? '')}
          placeholder="文件、功能、边界"
        />
      </label>
      <div className="review-form-heading">
        <b>实际测试</b>
        <button
          type="button"
          className="btn small"
          disabled={checks.length >= 12}
          onClick={() => setChecks(xs => [...xs, { ...emptyCheck }])}
        >
          ＋ 测试
        </button>
      </div>
      {checks.map((c, i) => (
        <div key={i} className="review-check-row">
          <label className="field">
            <span>测试名称</span>
            <input
              name={prefix + 'Name' + i}
              required
              maxLength={160}
              value={c.name}
              onChange={e => update(i, 'name', e.target.value)}
            />
          </label>
          <label className="field">
            <span>结果</span>
            <select
              name={prefix + 'Status' + i}
              value={c.status}
              onChange={e => update(i, 'status', e.target.value)}
            >
              <option value="passed">通过</option>
              <option value="failed">失败</option>
              <option value="not_run">未运行 / 无法验证</option>
            </select>
          </label>
          <label className="field wide">
            <span>实测输出或原因</span>
            <textarea
              name={prefix + 'Result' + i}
              required
              maxLength={1000}
              rows={2}
              value={c.result}
              onChange={e => update(i, 'result', e.target.value)}
            />
          </label>
          <details className="wide">
            <summary>绑定单项检查及输入哈希（用于选择性复验）</summary>
            <label className="field">
              <span>检查范围与相关依赖</span>
              <input
                name={prefix + 'CheckScope' + i}
                maxLength={800}
                value={c.scope ?? ''}
                onChange={e => update(i, 'scope', e.target.value)}
                placeholder="产品与检查依赖边界"
              />
            </label>
            <label className="field">
              <span>相关文件 SHA-256（每行：哈希 空格 仓库相对路径）</span>
              <textarea
                name={prefix + 'Inputs' + i}
                rows={3}
                value={c.inputText}
                onChange={e => update(i, 'inputText', e.target.value)}
                placeholder="64位SHA-256 src/example.ts"
              />
            </label>
          </details>
          {checks.length > 1 && (
            <button
              type="button"
              className="link"
              onClick={() => setChecks(xs => xs.filter((_, n) => n !== i))}
            >
              删除此项
            </button>
          )}
        </div>
      ))}
    </section>
  )
}
const emptyFinding: ReviewFinding = { key: '', category: 'product_blocker', note: '' }
export function FindingsEditor({ task, approved }: { task: Task; approved: boolean }) {
  const [rows, setRows] = useState<ReviewFinding[]>(approved ? [] : [{ ...emptyFinding }])
  function change(i: number, key: keyof ReviewFinding, value: string) {
    setRows(xs => xs.map((x, n) => (n === i ? { ...x, [key]: value } : x)))
  }
  return (
    <section className="review-form-panel">
      <div className="review-form-heading">
        <b>{approved ? '一般改进建议（可选）' : '阻断问题'}</b>
        <button
          type="button"
          className="btn small"
          disabled={rows.length >= 12}
          onClick={() =>
            setRows(xs => [...xs, { ...emptyFinding, category: approved ? 'suggestion' : 'product_blocker' }])
          }
        >
          ＋ 问题
        </button>
      </div>
      {!!task.reviewIssues?.length && (
        <p className="hint">
          同一个问题请复用原标识：{task.reviewIssues.map(i => i.key + '（' + i.count + '次）').join('、')}
        </p>
      )}
      {rows.map((f, i) => (
        <div className="review-check-row" key={i}>
          <label className="field">
            <span>稳定问题标识</span>
            <input
              name={'findingKey' + i}
              required
              pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,63}"
              value={f.key}
              onChange={e => change(i, 'key', e.target.value)}
              placeholder="例如 mobile-overflow"
            />
          </label>
          <label className="field">
            <span>分类</span>
            <select
              name={'findingCategory' + i}
              value={f.category}
              onChange={e => change(i, 'category', e.target.value)}
            >
              {!approved && (
                <>
                  <option value="product_blocker">产品阻断 · 功能/体验不符</option>
                  <option value="test_blocker">测试阻断 · 未能验证</option>
                </>
              )}
              <option value="suggestion">一般建议 · 非阻断</option>
            </select>
          </label>
          <label className="field wide">
            <span>具体证据 / 怎样算通过</span>
            <textarea
              name={'findingNote' + i}
              required
              rows={2}
              maxLength={1200}
              value={f.note}
              onChange={e => change(i, 'note', e.target.value)}
            />
          </label>
          {(approved || rows.length > 1) && (
            <button
              type="button"
              className="link"
              onClick={() => setRows(xs => xs.filter((_, n) => n !== i))}
            >
              删除此项
            </button>
          )}
        </div>
      ))}
    </section>
  )
}
export function parseWorkflowForm(body: Input) {
  if (body.wfStructured === 'yes') {
    body.workflow = {
      structured: true,
      ...(body.wfMethod && body.wfMethod !== 'none'
        ? { experience: { method: body.wfMethod, to: body.wfReviewer } }
        : {}),
    }
  }
  for (const key of ['wfStructured', 'wfMethod', 'wfReviewer']) delete body[key]
  for (const [prefix, key] of [
    ['ev', 'evidence'],
    ['verify', 'verification'],
  ]) {
    if (!(prefix + 'Scope' in body)) continue
    const checks = []
    for (let i = 0; i < 12; i++) {
      if (!(prefix + 'Name' + i in body)) continue
      const scope = String(body[prefix + 'CheckScope' + i] ?? '').trim(),
        raw = String(body[prefix + 'Inputs' + i] ?? '').trim()
      const inputs = raw
        ? raw
            .split(/\r?\n/)
            .filter(x => x.trim())
            .map(line => {
              const m = line.trim().match(/^(\S+)\s+(.+)$/)
              return { sha256: m?.[1] ?? '', path: m?.[2] ?? line.trim() }
            })
        : []
      checks.push({
        name: body[prefix + 'Name' + i],
        status: body[prefix + 'Status' + i],
        result: body[prefix + 'Result' + i],
        ...(scope || raw ? { scope, inputs } : {}),
      })
      for (const k of ['Name', 'Status', 'Result', 'CheckScope', 'Inputs']) delete body[prefix + k + i]
    }
    body[key] = {
      commit: body[prefix + 'Commit'] ?? '',
      artifactHash: body[prefix + 'Artifact'] ?? '',
      scope: body[prefix + 'Scope'],
      checks,
    }
    for (const k of ['Commit', 'Artifact', 'Scope']) delete body[prefix + k]
  }
  const selected = []
  for (let i = 0; i < 12; i++) {
    const key = 'inheritCheck' + i
    if (key in body) {
      selected.push(body[key])
      delete body[key]
    }
  }
  if (selected.length) {
    body.inheritChecks = selected
    body.confirmInputs = body.confirmInputs === 'yes'
    const raw = String(body.changePaths ?? '').trim()
    body.changes = raw
      ? raw
          .split(/\r?\n/)
          .filter(x => x.trim())
          .map(line => {
            const m = line.trim().match(/^(\S+)\s+(\S+)\s+(.+)$/)
            return {
              before: m?.[1] === '-' ? '' : (m?.[1] ?? ''),
              after: m?.[2] === '-' ? '' : (m?.[2] ?? ''),
              path: m?.[3] ?? line.trim(),
            }
          })
      : []
  } else {
    delete body.confirmInputs
    delete body.changeReview
  }
  delete body.changePaths
  const scopeResolutions = []
  for (let i = 0; i < 64; i++) {
    const id = body['scopeResolve' + i],
      reason = body['scopeResolveReason' + i]
    if (id) scopeResolutions.push({ id, reason })
    delete body['scopeResolve' + i]
    delete body['scopeResolveReason' + i]
  }
  if (scopeResolutions.length) body.scopeResolutions = scopeResolutions
  if ('confirmScope' in body) body.confirmScope = body.confirmScope === 'yes'
  const findings = []
  for (let i = 0; i < 12; i++) {
    if (!('findingKey' + i in body)) continue
    findings.push({
      key: body['findingKey' + i],
      category: body['findingCategory' + i],
      note: body['findingNote' + i],
    })
    for (const k of ['Key', 'Category', 'Note']) delete body['finding' + k + i]
  }
  if (findings.length) body.findings = findings
  if (body.reuseEvidence === 'yes') body.reuseEvidence = true
  if (body.experienced === 'yes') body.experienced = true
  if ('enabled' in body) {
    body.enabled = body.enabled === 'yes'
    if ('maxRuns' in body) body.maxRuns = Number(body.maxRuns)
  }
  if ('returnVersion' in body) body.returnVersion = Number(body.returnVersion)
}
export function EvidenceNote({ evidence, label }: { evidence: ReviewEvidence; label: string }) {
  return (
    <div className="review-data">
      <b>{label}</b>
      {evidence.commit && (
        <div>
          <small>commit</small> <code>{evidence.commit}</code>
        </div>
      )}
      {evidence.artifactHash && (
        <div>
          <small>产物 SHA-256</small> <code>{evidence.artifactHash}</code>
        </div>
      )}
      <p>{evidence.scope}</p>
      <ul>
        {evidence.checks.map(c => (
          <li key={c.name}>
            <b>{c.name}</b>{' '}
            <span className={'review-check ' + c.status}>
              {c.status === 'passed' ? '通过' : c.status === 'failed' ? '失败' : '未验证'}
            </span>
            <p>{c.result}</p>
            {c.inputs && (
              <details>
                <summary>相关输入及范围</summary>
                <p>{c.scope}</p>
                <ul>
                  {c.inputs.map(i => (
                    <li key={i.path}>
                      {i.path}
                      <br />
                      <code>{i.sha256}</code>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}
export function InheritanceEditor({ candidates }: { candidates: InheritedCheck[] }) {
  if (!candidates.length) return null
  return (
    <section className="review-form-panel">
      <strong>逐项复用候选 · 尚未确认</strong>
      <p className="hint">
        只有实际核对当前与旧提交差异、产物、每项依赖和测试哈希后，才可勾选。选中的项从上方本轮实测列表删除；其余项逐项填写当前复验结果。无法确认则全部复验。
      </p>
      {candidates.map((c, i) => (
        <label key={c.name} className="wake-check">
          <input type="checkbox" name={'inheritCheck' + i} value={c.name} />
          <span>
            {c.name} · 第 {c.sourceRound} 轮 @{displayHandle(c.verifiedBy)}
            <br />
            <small>
              {c.check.scope} · {c.check.result}
            </small>
          </span>
        </label>
      ))}
      <label className="field">
        <span>实际核对提交差异、输入/依赖哈希及影响范围</span>
        <textarea name="changeReview" maxLength={1800} rows={3} />
      </label>
      <label className="field">
        <span>实际变更清单（每行：旧SHA256 新SHA256 相对路径；新增/删除端用 -）</span>
        <textarea name="changePaths" rows={3} />
      </label>
      <label className="wake-check">
        <input type="checkbox" name="confirmInputs" value="yes" />
        <span>我已实际核对上述绑定及变更影响；选中项的旧证据在本轮仍有效。</span>
      </label>
    </section>
  )
}
export function InheritanceNote({
  items,
  confirmed = false,
}: {
  items: InheritedCheck[]
  confirmed?: boolean
}) {
  if (!items.length) return null
  return (
    <div className="review-data">
      <b>{confirmed ? '已确认继承的旧独立证据' : '逐项复用候选 · 尚待独审'}</b>
      <ul>
        {items.map(c => (
          <li key={c.name}>
            <b>{c.name}</b> · 第 {c.sourceRound} 轮 @{displayHandle(c.verifiedBy)}
            <p>{c.check.result}</p>
            <details>
              <summary>旧提交、产物与输入凭证</summary>
              <code>{c.commit}</code>
              <br />
              <code>{c.artifactHash}</code>
              <p>{c.check.scope}</p>
              <ul>
                {c.check.inputs?.map(i => (
                  <li key={i.path}>
                    {i.path}
                    <br />
                    <code>{i.sha256}</code>
                  </li>
                ))}
              </ul>
            </details>
            {!!c.confirmations?.length && (
              <details>
                <summary>历次独立确认（{c.confirmations.length}轮）</summary>
                <ul>
                  {c.confirmations.map(step => (
                    <li key={step.round}>
                      第 {step.round} 轮 @{displayHandle(step.by)} · {stamp(step.at)}
                      <br />
                      <small>从第 {step.fromRound} 轮</small>
                      <br />
                      <code>{step.fromCommit}</code>
                      <br />
                      <code>{step.commit}</code>
                      <p>相同产物与单项范围/输入已核对（详细差异见该轮历史）</p>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            {confirmed && (
              <p>
                本轮 @{displayHandle(c.confirmedBy)} 核对：{c.changeReview}
              </p>
            )}
            {confirmed && !!c.changes?.length && (
              <details>
                <summary>本轮实际变更清单</summary>
                <ul>
                  {c.changes.map(d => (
                    <li key={d.path}>
                      {d.path}
                      <br />旧 <code>{d.before || '新增'}</code>
                      <br />新 <code>{d.after || '删除'}</code>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}
export function ObligationsNote({
  task,
  items,
  grants,
}: {
  task?: Task
  items?: ReviewObligation[]
  grants?: ScopeGrant[]
}) {
  const pending = items ?? (task ? unresolvedObligations(task) : []),
    current = grants ?? task?.reviewScopeGrants ?? []
  if (!pending.length) return null
  return (
    <section className="review-data" aria-label="未解决验收义务">
      <b>未解决验收义务 · {pending.length} 项</b>
      <p className="hint">
        删项、改名或缩小范围不能清除旧失败。独立复验原检查通过，或经用户授权和独立审核确认范围变更，才能解除。
      </p>
      <ul>
        {pending.map(o => {
          const g = current.find(
            g => g.id === o.id && (!task || g.specRevision === task.workflow?.specRevision),
          )
          return (
            <li key={o.id}>
              <b>{o.name}</b> · {o.check.status === 'failed' ? '失败' : '未验证'} · 第 {o.sourceRound} 轮 @
              {o.sourceBy}
              <p>{o.check.result}</p>
              <details>
                <summary>原检查范围与输入</summary>
                <p>{o.check.scope ?? o.evidenceScope}</p>
                {o.check.inputs?.map(i => (
                  <p key={i.path}>
                    {i.path}
                    <br />
                    <code>{i.sha256}</code>
                  </p>
                ))}
              </details>
              {g && (
                <p>
                  用户 @{displayHandle(g.by)} 已授权{g.replacement ? '替换为 ' + g.replacement : '废弃此义务'}
                  ：{g.reason}
                  （仍待独立审核确认）
                </p>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
export function ScopeAuthorizationFields({ task }: { task: Task }) {
  const items = unresolvedObligations(task)
  return (
    <>
      <ObligationsNote task={task} />
      <label className="field">
        <span>选择验收义务</span>
        <select name="obligationId" required>
          {items.map(o => (
            <option key={o.id} value={o.id}>
              {o.name} · 第{o.sourceRound}轮 {o.id}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>范围授权</span>
        <select name="enabled" defaultValue="yes">
          <option value="yes">明确授权替换或废弃</option>
          <option value="no">撤销既有授权</option>
        </select>
      </label>
      <label className="field">
        <span>替换检查名称（废弃则留空）</span>
        <input name="replacement" maxLength={160} />
      </label>
      <label className="field">
        <span>用户授权原因 / 新验收条件</span>
        <textarea name="scopeReason" rows={3} maxLength={1800} />
      </label>
      <label className="wake-check">
        <input type="checkbox" name="confirmScope" value="yes" />
        <span>我明确同意改变该检查的验收范围。旧义务保留到独立审核核验替换或废弃。</span>
      </label>
    </>
  )
}
export function ScopeResolutionEditor({ task }: { task: Task }) {
  const items = unresolvedObligations(task),
    grants = (task.reviewScopeGrants ?? []).filter(
      g => g.specRevision === task.workflow?.specRevision && items.some(o => o.id === g.id),
    )
  if (!grants.length) return null
  return (
    <section className="review-form-panel">
      <strong>用户已授权的验收范围变化</strong>
      <p className="hint">
        独立确认实际范围、需求及替换检查；替换项须本轮新测通过，不能继承。若证据不足，不选择。
      </p>
      {grants.map((g, i) => (
        <div key={g.id}>
          <label className="wake-check">
            <input type="checkbox" name={'scopeResolve' + i} value={g.id} />
            <span>
              {items.find(o => o.id === g.id)?.name} → {g.replacement || '废弃'} · @{displayHandle(g.by)}
              <br />
              <small>{g.reason}</small>
            </span>
          </label>
          <label className="field">
            <span>独立核对范围变化的实际证据</span>
            <textarea name={'scopeResolveReason' + i} rows={2} maxLength={1800} />
          </label>
        </div>
      ))}
    </section>
  )
}
export function ObligationResolutionNote({ items }: { items: ObligationResolution[] }) {
  if (!items.length) return null
  return (
    <div className="review-data">
      <b>本轮已解除的验收义务</b>
      <ul>
        {items.map(r => (
          <li key={r.obligation.id}>
            <b>{r.obligation.name}</b> · 原第{r.obligation.sourceRound}轮 ·{' '}
            {r.kind === 'verified' ? '同范围实际复验通过' : '授权范围调整已独立确认'}
            <p>
              @{displayHandle(r.by)} · {stamp(r.at)}
            </p>
            {r.check && (
              <p>
                {r.check.name}：{r.check.result}
              </p>
            )}
            {r.authorization && (
              <p>
                用户 @{displayHandle(r.authorization.by)}：{r.authorization.reason}；独审确认：{r.reason}
              </p>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}
export function FindingNote({ findings }: { findings: ReviewFinding[] }) {
  return (
    !!findings.length && (
      <div className="review-data">
        <b>审核问题</b>
        <ul>
          {findings.map(f => (
            <li key={f.key}>
              <span className={'review-check ' + (f.category === 'suggestion' ? 'passed' : 'failed')}>
                {f.category === 'product_blocker'
                  ? '产品阻断'
                  : f.category === 'test_blocker'
                    ? '测试阻断'
                    : '一般建议'}
              </span>{' '}
              <code>{f.key}</code>
              <p>{f.note}</p>
            </li>
          ))}
        </ul>
      </div>
    )
  )
}
export function ExperienceNote({ task }: { task: Task }) {
  const {
    board: { actors },
  } = useHub()
  const x = task.experienceReview
  if (!x) return null
  return (
    <section className="review-note experience-note" aria-label="体验审核">
      <header>
        <CheckCircle2 size={17} />
        <strong>第 {x.round} 轮 · 体验审核</strong>
        <span>
          {x.decision === 'approved' ? '体验通过' : x.decision === 'changes' ? '体验退回' : '等待用户体验'}
        </span>
      </header>
      <p>
        <Member actors={actors} id={x.to} /> · {x.method === 'preview' ? '网页预览' : '实机体验'}
      </p>
      {!x.decision && <p className="hint">技术审核已通过。请先体验这一版，再决定是否完成或提出改进。</p>}
      {x.method === 'preview' ? (
        <a className="btn primary experience-entry" href={x.entry} target="_blank" rel="noopener noreferrer">
          <ExternalLink size={16} /> 打开体验预览
        </a>
      ) : (
        <div className="review-data">
          <b>实机体验步骤</b>
          <p>{x.entry}</p>
        </div>
      )}
      <div className="review-data">
        <small>本轮体验产物 SHA-256</small>
        <code>{x.artifactHash}</code>
      </div>
      {x.decision && (
        <>
          <p>{x.feedback}</p>
          <p className="hint">
            {stamp(x.decidedAt!)} · @{displayHandle(x.decidedBy)}
          </p>
          {x.findings && <FindingNote findings={x.findings} />}
        </>
      )}
    </section>
  )
}
export function ContinuationNote({ task }: { task: Task }) {
  const revision = revisionRound(task)
  const c =
      revision &&
      task.reviewContinuation?.round === revision.round &&
      task.reviewContinuation?.phase === revision.phase &&
      task.reviewContinuation.owner === task.owner
        ? task.reviewContinuation
        : undefined,
    g = task.continuationGrant
  if (!c && !g && !task.continuationDefault && !task.executionPlan) return null
  const activeGrant = !!g && g.remaining > 0 && g.expiresAt > Date.now()
  const states = {
    pending: '待接续',
    running: '接续中 · 等待实际进展',
    continued: '已记录修改进展',
    blocked: '接续受阻',
    cancelled: '已取消',
  }
  return (
    <section className="review-note" aria-label="退回接续">
      <header>
        <AlertTriangle size={16} />
        <strong>退回后的处理</strong>
        <span>
          {c
            ? states[c.state]
            : task.continuationDefault
              ? '已设项目默认'
              : g
                ? activeGrant
                  ? '自动继续已开启'
                  : '自动继续已到期或用完'
                : '手动继续'}
        </span>
      </header>
      {task.executionPlan && (
        <p className="hint">
          {task.executionPlan.mode === 'interactive'
            ? '交互执行：命令/构建/实机验证留在原交互会话。'
            : '原会话后台修改；需命令授权时接管。'}
        </p>
      )}
      {task.executionPlan?.verification && (
        <details>
          <summary>构建与测试计划</summary>
          <p>{task.executionPlan.verification}</p>
        </details>
      )}
      {task.continuationDefault && !g && (
        <p className="hint">
          领取时继承 {task.continuationDefault.project} 项目对 @
          {displayHandle(task.continuationDefault.owner)}{' '}
          的默认，仍需有效原会话。若项目默认已关闭或变更，则不会启动。
        </p>
      )}
      {c && (
        <p>
          第 {c.round} 轮 · {c.phase === 'technical' ? '技术' : '体验'}退回 → @{displayHandle(c.owner)} ·{' '}
          {stamp(c.createdAt)}
        </p>
      )}
      {c?.diagnostic && (
        <p className="review-diagnostic">
          同一问题多次退回，暂停自动接续；下次提交须记录专项诊断（根因、修复、复验）。
        </p>
      )}
      {g && (
        <p className="hint">
          原执行者 @{displayHandle(g.owner)}{' '}
          {activeGrant ? '自动继续，剩余 ' + g.remaining + ' 次。' : '自动继续额度已用完或到期。'}
          <span className="hint"> · 到期 {stamp(g.expiresAt)}。未登记会话或离线会等待。</span>
        </p>
      )}
      {!g && !task.continuationDefault && c?.state === 'pending' && (
        <p className="hint">本轮修改要求已保存，等待原执行者手动继续。</p>
      )}
    </section>
  )
}
