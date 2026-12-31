import { displayHandle } from '../shared/model'
import { useRef, useState, type FormEvent, type ReactNode } from 'react'
import { isWakeAgent, wakeActor, wakeOpen, type Wake } from '../shared/wake'
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronRight,
  Copy,
  KeyRound,
  Loader2,
  Plus,
  X,
} from 'lucide-react'
import {
  Fault,
  accountOf,
  homeAccount,
  canSeeTask,
  priorities,
  stages,
  taskAccount,
  taskVisibility,
  visibilityNames,
  type Visibility,
  type Action,
  type Input,
  type Task,
} from '../shared/model'
import { copyText, describe, type TokenResult } from './api'
import { useHub, type Panel } from './context'
import { Overlay } from './Drawer'
import { ReviewerField, ReviewPlanFields } from './Review'
import {
  EvidenceEditor,
  EvidenceNote,
  FindingsEditor,
  InheritanceEditor,
  ObligationsNote,
  ScopeAuthorizationFields,
  ScopeResolutionEditor,
  WorkflowFields,
  parseWorkflowForm,
} from './ReviewWorkflow'
import { DescriptionEditor, ReadDescription } from './TaskDescription'
import { HandoffNote } from './Sections'
import { Bot, Member, PriorityIcon, Project } from './visuals'

export { TaskDrawer } from './Drawer'
const labels: Record<Action, string> = {
  create: '新建任务',
  edit: '编辑任务',
  visibility: '切换任务可见性',
  claim: '领取任务',
  progress: '更新进度',
  block: '标记受阻',
  resume: '恢复执行',
  handoff: '交接任务',
  complete: '提交审核',
  submit: '提交审核',
  retargetreview: '调整审核人',
  migrate: '迁移旧工单',
  unmigrate: '撤回迁移',
  approve: '审核通过',
  revise: '退回修改',
  experienceapprove: '体验通过',
  experiencerevise: '退回体验修改',
  scopeauthorize: '验收范围授权',
  continuationauthorize: '退回后自动继续',
  continuationstart: '我来手动继续',
  continuationcancel: '停止本轮自动继续',
  release: '退回队列',
  archive: '归档任务',
  restore: '恢复到看板',
  reopen: '重新打开',
}
const results: Record<Action, string> = {
  create: '任务已创建',
  edit: '任务已保存',
  visibility: '可见性已更新',
  claim: '已领取任务',
  progress: '进度已更新',
  block: '已记录阻碍',
  resume: '已恢复执行',
  handoff: '已发起交接',
  complete: '任务已提交审核',
  submit: '任务已提交审核',
  retargetreview: '已调整审核人',
  migrate: '旧轮已归档，等待重新送审',
  unmigrate: '已恢复旧审核轮次',
  approve: '审核通过，任务已完成',
  revise: '已退回原领取人修改',
  experienceapprove: '体验通过，任务已完成',
  experiencerevise: '已退回原执行者继续改善',
  scopeauthorize: '验收范围授权已记录，待独立审核确认',
  continuationauthorize: '自动接续授权已更新',
  continuationstart: '已记录本轮接续',
  continuationcancel: '已取消自动待接续',
  release: '已退回队列',
  archive: '任务已归档',
  restore: '已恢复到看板',
  reopen: '任务已重新打开',
}
type TaskDialog = Extract<Panel, { kind: 'task' }>
type AgentDialog = Extract<Panel, { kind: 'agent' }>
function Frame({
  title,
  close,
  children,
  busy = false,
  lock = false,
}: {
  title: string
  close: () => void
  children: ReactNode
  busy?: boolean
  lock?: boolean
}) {
  return (
    <Overlay label={title} close={close} locked={busy || lock}>
      <header className="modal-head">
        <h2>{title}</h2>
        {!lock && (
          <button type="button" className="icon close" title="关闭" disabled={busy} onClick={close}>
            <X size={18} />
          </button>
        )}
      </header>
      {children}
    </Overlay>
  )
}
function Footer({
  close,
  busy,
  submit,
  warn = false,
  icon,
}: {
  close: () => void
  busy: boolean
  submit: string
  warn?: boolean
  icon?: ReactNode
}) {
  return (
    <footer className="modal-footer">
      <button className="btn" type="button" disabled={busy} onClick={close}>
        取消
      </button>
      <button className={'btn ' + (warn ? 'danger' : 'primary')} disabled={busy}>
        {busy ? <Loader2 className="spin" size={15} /> : icon}
        {submit}
      </button>
    </footer>
  )
}
function TextArea({
  name,
  label,
  placeholder,
  maxLength = 2400,
  optional = false,
  focus = false,
  defaultValue = '',
  rows = 3,
}: {
  name: string
  label: string
  placeholder: string
  maxLength?: number
  optional?: boolean
  focus?: boolean
  defaultValue?: string
  rows?: number
}) {
  return (
    <label className="field">
      <span>
        {label}
        {optional && <em>可选</em>}
      </span>
      <textarea
        name={name}
        required={!optional}
        rows={rows}
        placeholder={placeholder}
        maxLength={maxLength}
        data-focus={focus ? '' : undefined}
        defaultValue={defaultValue}
      />
    </label>
  )
}
function Percent({ task }: { task: Task }) {
  const [value, setValue] = useState(String(task.progress))
  return (
    <div className="field">
      <span>当前进度</span>
      <div className="percent-line">
        <input
          type="range"
          min="0"
          max="99"
          aria-label="拖动调整进度"
          value={value || '0'}
          onChange={e => setValue(e.target.value)}
        />
        <label>
          <input
            aria-label="当前进度百分比"
            name="progress"
            type="number"
            min={0}
            max={99}
            value={value}
            onChange={e => setValue(e.target.value)}
            required
          />
          %
        </label>
      </div>
    </div>
  )
}
function Target({
  value,
  onSelect,
  exclude,
  heading = '指定领取人',
  visibility = 'private',
  accountId,
  preserveExisting = false,
}: {
  value?: string | null
  onSelect?: (id: string) => void
  exclude?: string | null
  heading?: string
  visibility?: Visibility
  accountId?: string
  preserveExisting?: boolean
}) {
  const {
    board: { actors, me },
  } = useHub()
  const own = accountId ?? accountOf(me)
  const choices = actors.filter(
    a =>
      a.active &&
      a.role !== 'reviewer' &&
      a.id !== exclude &&
      (visibility === 'public' || accountOf(a) === own || (preserveExisting && a.id === value)),
  )
  return (
    <label className="field">
      <span>
        {heading}
        <em>可选</em>
      </span>
      <select
        key={visibility}
        name="to"
        onChange={e => onSelect?.(e.currentTarget.value)}
        defaultValue={choices.some(a => a.id === value) ? value || '' : ''}
      >
        <option value="">
          {visibility === 'public' ? '公开队列 · 所有账户可领取' : '账户私有队列 · 仅本账户成员'}
        </option>
        {choices.map(a => (
          <option key={a.id} value={a.id}>
            {a.name} (@{displayHandle(a.id)}) · {accountOf(a)}
          </option>
        ))}
      </select>
    </label>
  )
}
function ContinuationDefaultField({
  project,
  target,
  visibility,
  mode,
}: {
  project: string
  target: string
  visibility: Visibility
  mode: string
}) {
  const {
    board: { me, continuationPolicies },
    request,
    refresh,
    notify,
  } = useHub()
  const name = project.trim().replace(/\s+/g, ' ')
  const policy = continuationPolicies?.find(p => p.project === name && p.owner === target)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [off, setOff] = useState(false)
  if (
    me.role !== 'admin' ||
    visibility !== 'private' ||
    !['dot', 'codex', 'agy'].includes(target) ||
    !name ||
    name === '通用'
  )
    return null
  async function update() {
    setError('')
    setBusy(true)
    try {
      await request(
        '/continuation-defaults',
        {
          project: name,
          owner: target,
          enabled: !policy?.enabled,
          revision: policy?.revision ?? 0,
          maxRuns: 3,
        },
        crypto.randomUUID(),
      )
      await refresh(true)
      setOff(false)
      notify(policy?.enabled ? '以后新单不再默认继续' : '已设为此项目和执行人的默认方式')
    } catch (e) {
      setError(describe(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="review-form-panel">
      <strong>退回后的默认处理</strong>
      <p className="hint">
        {mode === 'interactive'
          ? '本单由原交互会话继续。'
          : mode === 'manual'
            ? '本单未选结构化独立审核，不自动继承。'
            : policy?.enabled
              ? '✓ 已默认自动继续 · 即可继承，无需重新授权。'
              : `一次为 ${name} · @${target} 设置默认，后续同项目工单直接继承。`}
      </p>
      {!policy?.enabled && (
        <button type="button" className="btn" disabled={busy} onClick={update}>
          设为此项目默认：退回后继续
        </button>
      )}
      <details>
        <summary>项目默认设置</summary>
        <p className="hint">
          每单领取后24小时内最多3次。仅已登记的原会话。关闭默认只影响未来及未领取任务；已领取任务可单独暂停。
        </p>
        {policy?.enabled && (
          <button type="button" className="btn" disabled={busy} onClick={update}>
            关闭此项目默认
          </button>
        )}
      </details>
      {policy?.enabled && mode === 'edit' && (
        <label className="wake-check">
          <input type="checkbox" checked={off} onChange={e => setOff(e.target.checked)} /> 仅本单不自动继续
        </label>
      )}
      <input type="hidden" name="continuationMode" value={off || mode !== 'edit' ? 'off' : 'default'} />
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </section>
  )
}
function DescriptionFields({ dialog, task }: { dialog: TaskDialog; task?: Task }) {
  const {
    board: { tasks, me },
  } = useHub()
  const fresh = dialog.action === 'create'
  const projects = [...new Set(tasks.map(t => t.project))]
  const [priority, setPriority] = useState(task?.priority ?? 'normal')
  const [visibility, setVisibility] = useState<Visibility>(task ? taskVisibility(task) : 'private')
  const [project, setProject] = useState(fresh ? (dialog.project ?? '') : (task?.project ?? ''))
  const [executor, setExecutor] = useState(fresh ? (dialog.to ?? '') : (task?.target ?? task?.owner ?? ''))
  const [execution, setExecution] = useState(task?.executionPlan?.mode ?? 'edit')
  const [structured, setStructured] = useState(true)
  const [planReady, setPlanReady] = useState(true)
  const simplified = fresh && accountOf(me) === homeAccount
  return (
    <>
      <label className="field">
        <span>任务标题</span>
        <input
          data-focus=""
          name="title"
          maxLength={120}
          required
          defaultValue={task?.title}
          placeholder="要完成什么？"
        />
      </label>
      <DescriptionEditor task={task} />
      <div className="field-grid">
        <label className="field">
          <span>项目</span>
          <input
            name="project"
            maxLength={40}
            list="projects"
            value={project}
            onChange={e => setProject(e.target.value)}
            placeholder="选择或输入新项目"
          />
          <datalist id="projects">
            {projects.map(name => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </label>
        <label className="field">
          <span>优先级</span>
          <div className="priority-select">
            <PriorityIcon level={priority} />
            <select
              name="priority"
              value={priority}
              onChange={e => setPriority(e.target.value as typeof priority)}
            >
              {Object.entries(priorities).map(([id, name]) => (
                <option key={id} value={id}>
                  {name}优先级
                </option>
              ))}
            </select>
          </div>
        </label>
      </div>
      {fresh && (
        <label className="field">
          <span>任务可见性</span>
          <select
            name="visibility"
            value={visibility}
            onChange={e => {
              setVisibility(e.target.value as Visibility)
              setExecutor('')
            }}
          >
            <option value="private">私有 · 仅所属账户</option>
            <option value="public">公开 · 所有账户</option>
          </select>
          <small className="hint">默认私有；公开会让其他账户阅读当前描述、进度与交接，请勿包含秘密。</small>
        </label>
      )}
      {(fresh || task?.stage === 'ready' || task?.stage === 'handoff') && (
        <Target
          value={executor}
          onSelect={setExecutor}
          exclude={task?.stage === 'handoff' ? task.handoff?.from : null}
          visibility={visibility}
          accountId={task ? taskAccount(task) : undefined}
          preserveExisting={!fresh}
        />
      )}
      <WorkflowFields task={task} structured={simplified ? structured : undefined} />
      <ReviewPlanFields
        task={task}
        visibility={visibility}
        onPlanReady={simplified ? setPlanReady : undefined}
      >
        {simplified && (
          <label className="wake-check">
            <input
              type="checkbox"
              name="wfStructured"
              value="yes"
              checked={structured}
              onChange={e => setStructured(e.target.checked)}
            />{' '}
            结构化技术审核（默认；旧式兼容才关闭）
          </label>
        )}
      </ReviewPlanFields>
      {((fresh && accountOf(me) === homeAccount) || task?.executionPlan) && (
        <details className="review-form-panel" open={execution === 'interactive' ? true : undefined}>
          <summary>
            实际执行与测试 · {execution === 'interactive' ? '原交互会话' : '原会话后台修改，必要时接管'}
          </summary>
          <label className="field">
            <span>执行方式</span>
            <select
              name="executionMode"
              value={execution}
              onChange={e => setExecution(e.target.value as 'edit' | 'interactive')}
            >
              <option value="edit">原会话继续修改 · 需交互时再接管</option>
              <option value="interactive">交互继续 · 需要命令、构建或实机测试</option>
            </select>
          </label>
          <p className="hint">
            {execution === 'interactive'
              ? '退回仍保存修改要求；不启动受限后台模型，由原交互会话完成需要审批的操作。'
              : 'AGY 后台能修改文件，命令/构建仍由有权限的交互会话执行；不会冒充测试通过。'}
          </p>
          <details>
            <summary>构建与测试计划（可选）</summary>
            <TextArea
              name="verificationPlan"
              label="执行前可核对的步骤和验收"
              optional
              maxLength={1600}
              defaultValue={task?.executionPlan?.verification}
              placeholder="项目范围、如何测试、需用户确认的步骤、预期产物。这里只记录计划，不直接执行命令。"
            />
          </details>
        </details>
      )}
      {fresh && accountOf(me) === homeAccount && (
        <ContinuationDefaultField
          project={project}
          target={executor}
          visibility={visibility}
          mode={!structured || !planReady ? 'manual' : execution}
        />
      )}
    </>
  )
}
function ActionFields({ task: t, action }: { task: Task; action: Action }) {
  const {
    board: { actors, me },
    preview,
  } = useHub()
  const [to, choose] = useState('')
  const handoff = t.handoff
  return (
    <>
      <div className="form-task">
        <div>
          <Project name={t.project} />
          <span className="mono">
            #{t.id} · v{t.version}
          </span>
        </div>
        <b>{t.title}</b>
        {action === 'claim' && <ReadDescription task={t} />}
      </div>
      {action === 'visibility' && (
        <>
          <label className="field">
            <span>切换为</span>
            <select name="visibility" defaultValue={taskVisibility(t) === 'private' ? 'public' : 'private'}>
              {Object.entries(visibilityNames).map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <p className="body-text">
            公开时所有已登录账户可读取当前任务内容并领取公开队列；此前私有历史不会开放。切回私有后其他账户失去访问，已被明确指定或正在执行的外部成员为了不中断工作保留当前必要访问。
          </p>
        </>
      )}
      {action === 'claim' && (
        <>
          {handoff && <HandoffNote handoff={handoff} />}
          {t.note && <p className="body-text">{t.note}</p>}
          <div className="claim-as">
            <span>由</span>
            <Member actors={actors} id={me.id} />
            <span>
              {t.stage === 'handoff' ? '接手' : '领取'}，当前进度 {t.progress}%
            </span>
          </div>
        </>
      )}
      {['handoff', 'progress', 'block'].includes(action) && <Percent task={t} />}
      {action === 'progress' && (
        <TextArea focus name="note" label="进展说明" placeholder="这次完成了哪些工作？" />
      )}
      {action === 'block' && (
        <TextArea focus name="note" label="当前阻碍" placeholder="卡在哪里？需要谁来协助？" />
      )}
      {action === 'resume' && (
        <TextArea focus name="note" label="恢复说明" optional placeholder="如何解决了阻碍？" />
      )}
      {action === 'handoff' && (
        <>
          <TextArea
            focus
            name="done"
            label="已经做到哪"
            rows={3}
            maxLength={3000}
            placeholder="列出已完成的部分和验证结果…"
            defaultValue={t.stage === 'active' || (t.blocker && t.note !== t.blocker) ? t.note : ''}
          />
          <TextArea
            name="next"
            label="下一步要做什么"
            rows={3}
            maxLength={3000}
            placeholder="给接手的 Agent 一条明确的起点…"
          />
          <TextArea
            name="context"
            label="阻碍与参考"
            optional
            rows={2}
            maxLength={3000}
            placeholder="分支、路径、相关链接或需要注意的问题…"
            defaultValue={t.stage === 'blocked' ? t.blocker || t.note : ''}
          />
          <Target
            heading="交给谁"
            onSelect={choose}
            exclude={me.id}
            visibility={taskVisibility(t)}
            accountId={taskAccount(t)}
          />
          {!preview &&
            wakeOpen(t) &&
            wakeActor(me) &&
            isWakeAgent(me.id) &&
            isWakeAgent(to) &&
            to !== me.id && (
              <div>
                <label className="wake-check">
                  <input type="checkbox" name="wake" value="yes" />
                  <span>
                    同时唤醒 @{displayHandle(to)} 接手执行
                    <br />
                    <small>需管理员授权。若已授权，对方会自动领取并运行一次。</small>
                  </span>
                </label>
                <label className="wake-session-choice">
                  唤醒会话模式（仅勾选唤醒时生效）
                  <select name="sessionMode" defaultValue="temporary" aria-label="交接唤醒会话模式">
                    <option value="temporary">临时会话</option>
                    <option value="persistent">持久会话</option>
                    <option value="bound">已绑定会话</option>
                  </select>
                </label>
              </div>
            )}
          <p className="hint">普通交接会保留进度，等待对方领取。请勿填入密钥或密码。</p>
        </>
      )}
      {(action === 'complete' || action === 'submit') && (
        <>
          <TextArea
            focus
            name="note"
            label="实际交付与验证"
            rows={4}
            maxLength={3000}
            placeholder="写明交付物、复核步骤、测试结果及未验证项…"
          />
          <ReviewerField task={t} />
          <ObligationsNote task={t} />
          {t.workflow && (
            <>
              <EvidenceEditor
                prefix="ev"
                prior={
                  t.review?.decision === 'changes' ||
                  (t.review?.decision === 'approved' && t.experienceReview?.decision === 'changes')
                    ? t.review?.evidence
                    : undefined
                }
                artifactRequired={!!t.workflow.experience}
              />
              {t.workflow.experience && (
                <TextArea
                  name="experienceEntry"
                  label={t.workflow.experience.method === 'preview' ? '实际体验预览 URL' : '实际实机体验步骤'}
                  placeholder={
                    t.workflow.experience.method === 'preview'
                      ? 'https://… 或本机 http://127.0.0.1:…'
                      : '如何打开产物、体验范围与操作步骤'
                  }
                  maxLength={1800}
                  defaultValue={t.experienceReview?.entry ?? ''}
                />
              )}
              {t.review?.decision === 'approved' && t.experienceReview?.decision === 'changes' && (
                <label className="wake-check">
                  <input name="reuseEvidence" value="yes" type="checkbox" />
                  <span>
                    确认同一 commit、同一产物及证据，申请复用已独立批准的技术审核
                    <br />
                    <small>内容、范围、需求或验证变化将重新技术审核，不能跳过。</small>
                  </span>
                </label>
              )}
            </>
          )}
          {t.reviewContinuation?.diagnostic && (
            <TextArea
              name="diagnosis"
              label="重复退回专项诊断（必填）"
              maxLength={1800}
              placeholder="复现同一问题、根因、已采取修复、实际复验证据"
            />
          )}
          <p className="hint">
            {t.workflow?.experience
              ? '先技术审核；通过后指定用户实际体验，最终确认才完成。'
              : '提交后由另一位成员复核。通过才会标记为已完成；若需修改，任务会退回给你。'}
          </p>
        </>
      )}
      {action === 'retargetreview' && (
        <>
          <ReviewerField task={t} editing />
          <p className="hint">本轮交付内容保持原样。公共审核仅限有权查看此任务的其他成员。</p>
        </>
      )}
      {(action === 'approve' || action === 'revise') && (
        <>
          <div className="review-evidence">
            <b>本轮实际交付与验证</b>
            <p>{t.review?.summary}</p>
          </div>
          {action === 'approve' ? (
            <TextArea
              focus
              name="note"
              label="通过说明"
              maxLength={3000}
              placeholder="你实际验收了什么？确认后任务正式完成。"
            />
          ) : (
            <TextArea
              focus
              name="note"
              label="修改要求"
              maxLength={3000}
              placeholder="具体指出未达标的地方，以及怎样才算通过。任务将退回原领取人。"
            />
          )}
          {t.workflow && t.review?.evidence && (
            <>
              <EvidenceNote evidence={t.review.evidence} label="提交绑定" />
              <ObligationsNote task={t} />
              <ScopeResolutionEditor task={t} />
              <EvidenceEditor prefix="verify" prior={t.review.evidence} verification />
              <InheritanceEditor candidates={t.review.reuseCandidates ?? []} />
              <FindingsEditor task={t} approved={action === 'approve'} />
            </>
          )}
        </>
      )}
      {(action === 'experienceapprove' || action === 'experiencerevise') && t.experienceReview && (
        <>
          <div className="review-evidence">
            <b>本轮已通过技术审核 · 体验产物</b>
            <p>{t.experienceReview.entry}</p>
            <code>{t.experienceReview.artifactHash}</code>
          </div>
          <input type="hidden" name="artifactHash" value={t.experienceReview.artifactHash} />
          {t.experienceReview.method === 'preview' && (
            <a className="btn" href={t.experienceReview.entry} target="_blank" rel="noopener noreferrer">
              打开实际预览 <ArrowUpRight size={16} />
            </a>
          )}
          <TextArea
            name="note"
            label={action === 'experienceapprove' ? '实际体验通过说明' : '体验需要改善的地方'}
            focus
            maxLength={3000}
            placeholder="只有实际体验后再确认；具体描述操作、视觉和感受。"
          />
          <label className="wake-check">
            <input type="checkbox" name="experienced" value="yes" required={action === 'experienceapprove'} />
            <span>我已实际体验本轮绑定产物</span>
          </label>
          <FindingsEditor task={t} approved={action === 'experienceapprove'} />
          <p className="hint">
            {action === 'experienceapprove'
              ? '确认后两阶段审核均完成。'
              : '退回后原执行者继续改善。产物变化须重新技术复核。'}
          </p>
        </>
      )}
      {action === 'scopeauthorize' && <ScopeAuthorizationFields task={t} />}
      {action === 'continuationauthorize' && (
        <>
          <label className="field">
            <span>退回后怎么做</span>
            <select
              name="enabled"
              defaultValue={
                t.continuationGrant &&
                t.continuationGrant.remaining > 0 &&
                t.continuationGrant.expiresAt > Date.now()
                  ? 'no'
                  : 'yes'
              }
            >
              <option value="yes">自动让原执行者继续修改</option>
              <option value="no">我来决定何时继续</option>
            </select>
          </label>
          <input type="hidden" name="owner" value={t.owner ?? ''} />
          <details>
            <summary>高级设置 · 默认最多3次／24小时</summary>
            <label className="field">
              <span>最多自动继续次数</span>
              <select name="maxRuns" defaultValue="3">
                <option value="1">1 次</option>
                <option value="2">2 次</option>
                <option value="3">3 次</option>
              </select>
            </label>
          </details>
          <p className="hint">
            原会话已登记就直接继续；未登记会等你设置。技术审核仍由独立审核人决定，不会自动通过。
          </p>
        </>
      )}
      {(action === 'continuationstart' || action === 'continuationcancel') && t.reviewContinuation && (
        <>
          <input type="hidden" name="returnVersion" value={t.reviewContinuation.returnVersion} />
          <p className="body-text">
            {action === 'continuationstart'
              ? '记录已接续此退回轮次；保持原执行身份并继续工作。'
              : '取消此待接续及剩余自动授权；工单和已有执行历史保留。'}
          </p>
        </>
      )}
      {action === 'release' && (
        <>
          <p className="body-text">任务将返回公共队列，保留当前进度和历史。其他成员可以重新领取。</p>
          <TextArea focus name="note" label="退回原因" placeholder="说明退回原因，方便后来者了解情况…" />
        </>
      )}
      {action === 'reopen' && (
        <>
          <TextArea focus name="note" label="重开原因" placeholder="写下还要做什么，任务将从 0% 重新开始。" />
          {!preview &&
            t.review?.mode === 'independent' &&
            t.review.decision === 'approved' &&
            t.owner &&
            actors.some(
              a => a.id === t.owner && a.active && a.role === 'agent' && accountOf(a) === taskAccount(t),
            ) && (
              <label className="wake-check">
                <input type="checkbox" name="to" value={t.owner} defaultChecked />
                <span>
                  交回 @{displayHandle(t.owner)} 修改
                  <br />
                  <small>等待原执行人领取，修改后仍需独立审核。</small>
                </span>
              </label>
            )}
        </>
      )}
      {action === 'archive' && (
        <p className="body-text">
          归档后，任务将从看板移至「已归档」。详情和所有交接记录都会保留，管理员可随时恢复。
        </p>
      )}
      {action === 'restore' && <p className="body-text">恢复后，任务将回到看板的「{stages[t.stage]}」列。</p>}
    </>
  )
}
function TaskForm({ dialog }: { dialog: TaskDialog }) {
  const { notify, panel, refresh, request, view, board, leaveReading } = useHub()
  const { action } = dialog
  const task = dialog.action === 'create' ? undefined : dialog.task
  const fromReader = dialog.action !== 'create' && dialog.origin === 'reader'
  const title =
    action === 'claim' && task?.stage === 'handoff'
      ? '接手任务'
      : action === 'approve' && task?.workflow
        ? '技术审核通过'
        : labels[action]
  const [error, setError] = useState('')
  const [stale, setStale] = useState(false)
  const [busy, setBusy] = useState(false)
  const last = useRef({ payload: '', key: '' })
  function close() {
    panel(null)
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy || stale) return
    const body: Input = Object.fromEntries(new FormData(e.currentTarget))
    if (task) {
      body.version = task.version
      // Browsers normalize textarea CRLF to LF. Leave an untouched source prompt byte-for-byte intact.
      if (action === 'edit' && body.fullPrompt === (task.fullPrompt ?? '').replace(/\r\n?/g, '\n'))
        delete body.fullPrompt
    }
    if (body.to === '__choose__') {
      setError('请选择独立审核人，或明确选公共审核')
      return
    }
    if ('progress' in body) body.progress = Number(body.progress)
    parseWorkflowForm(body)
    if (action === 'create' || action === 'edit') {
      if ('executionMode' in body) {
        const next = { mode: body.executionMode, verification: body.verificationPlan ?? '' }
        if (action === 'create' || JSON.stringify(next) !== JSON.stringify(task?.executionPlan))
          body.executionPlan = next
        delete body.executionMode
        delete body.verificationPlan
      }
    }
    const payload = JSON.stringify(body)
    const withWake = action === 'handoff' && body.wake === 'yes'
    delete body.wake
    if (!withWake) delete body.sessionMode
    if (last.current.payload !== payload) last.current = { payload, key: crypto.randomUUID() }
    setBusy(true)
    setError('')
    try {
      const path = task ? '/tasks/' + task.id + '/' + (withWake ? 'handoff-wake' : action) : '/tasks'
      if (action === 'reopen' && body.to) {
        const info = await request<{ capabilities?: { compactTasks?: boolean } }>('/me')
        if (!info.capabilities?.compactTasks) throw Error('服务端尚不支持定向交回，未重新打开')
      }
      if (task && withWake && body.sessionMode && body.sessionMode !== 'temporary') {
        const support = await request<{ sessionProtocol?: number }>('/tasks/' + task.id + '/wakes')
        if (support.sessionProtocol !== 1) throw Error('服务端不支持会话模式，未交接，请先更新')
      }
      const result = await request<{ task: Task; wake?: Wake }>(path, body, last.current.key)
      await refresh(true)
      close()
      if (fromReader) {
        // Preserve chapter/hash and scroll on normal reader actions; do not leave restricted detail visible after revocation.
        if (!canSeeTask(result.task, board.me)) leaveReading(null)
      } else if (
        action === 'archive' ||
        action === 'restore' ||
        (board.me.role === 'reviewer' && ['approve', 'revise'].includes(action))
      )
        view(null)
      else if (action === 'create' || action === 'claim') view(result.task.id)
      notify(
        result.wake
          ? result.wake.state === 'waiting'
            ? '已交接，等待管理员授权后唤醒'
            : '已交接并请求唤醒'
          : action === 'approve' && result.task.reviewPhase === 'experience' && result.task.stage === 'review'
            ? '技术审核已通过，等待用户体验'
            : results[action],
      )
    } catch (err) {
      setError(describe(err))
      if (
        err instanceof Fault &&
        err.status === 409 &&
        ![
          'capacity',
          'not_paired',
          'busy',
          'session_unbound',
          'evidence_stale',
          'evidence_coverage',
          'obligation_unresolved',
        ].includes(err.code)
      ) {
        setStale(true)
        void refresh(true)
      }
    } finally {
      setBusy(false)
    }
  }
  return (
    <Frame title={title} close={close} busy={busy}>
      <form onSubmit={submit}>
        <div className="fields">
          {!task || action === 'edit' ? (
            <DescriptionFields dialog={dialog} task={task} />
          ) : (
            <ActionFields task={task} action={action} />
          )}
        </div>
        {error && (
          <div className="error form-error" role="alert">
            {error}
          </div>
        )}
        {stale ? (
          <footer className="modal-footer">
            <button
              className="btn"
              type="button"
              onClick={() => {
                close()
                if (task && !fromReader) view(task.id)
              }}
            >
              查看最新记录 <ArrowRight size={15} />
            </button>
          </footer>
        ) : (
          <Footer
            close={close}
            busy={busy}
            submit={action === 'edit' ? '保存更改' : action === 'handoff' ? '提交交接' : title}
            icon={action === 'create' ? <Plus size={15} /> : undefined}
          />
        )}
      </form>
    </Frame>
  )
}
function AgentForm({ dialog }: { dialog: AgentDialog }) {
  const { notify, panel, refresh, request, preview } = useHub()
  const { actor, action, account } = dialog
  const create = action === 'create'
  const disable = action === 'disable'
  const title = account
    ? create
      ? '邀请独立账户'
      : disable
        ? '停用账户'
        : '重置账户密钥'
    : create
      ? '接入 Agent'
      : disable
        ? '停用成员'
        : actor?.active
          ? '重置密钥'
          : '启用成员'
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [id, setId] = useState('')
  function close() {
    panel(null)
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    const body: Input = Object.fromEntries(new FormData(e.currentTarget))
    try {
      const response = await request<TokenResult>(
        create
          ? account
            ? '/accounts'
            : '/agents'
          : (account ? '/accounts/' : '/agents/') + actor!.id + '/' + action,
        body,
      )
      if (disable) {
        close()
        notify('已停用成员')
      } else panel({ kind: 'token', result: response })
      void refresh(true)
    } catch (err) {
      setError(describe(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Frame title={title} close={close} busy={busy}>
      <form onSubmit={submit}>
        <div className="fields">
          {create ? (
            <>
              <div className="new-avatar">
                <Bot id={id || 'atlas'} size={47} />
                <span>
                  {account
                    ? '为朋友创建独立账户并签发密钥。账户可独立发单、领单、管理自己的 Agent，不可查看其他账户私有任务。'
                    : '签发独立密钥：可选择执行 Agent 或仅能处理明确指定待审核工单的专用审核身份。'}
                </span>
              </div>
              {!account && (
                <label className="field">
                  <span>成员权限</span>
                  <select name="role">
                    <option value="agent">执行 Agent</option>
                    <option value="reviewer">专用审核 · 仅指定待审核工单</option>
                  </select>
                </label>
              )}
              <label className="field">
                <span>显示名称</span>
                <input name="name" data-focus="" placeholder="例如 Atlas" required maxLength={40} />
              </label>
              <label className="field">
                <span>成员标识</span>
                <input
                  name="id"
                  placeholder="例如 atlas"
                  required
                  minLength={2}
                  maxLength={32}
                  pattern="[a-z][a-z0-9_\-]{1,31}"
                  value={id}
                  onChange={e => setId(e.target.value.toLowerCase())}
                  spellCheck={false}
                  autoComplete="off"
                />
              </label>
              <div className="hint">
                以英文字母开头，可使用数字、短横线和下划线。创建后使用 @{id || 'atlas'} 指定此成员。
              </div>
            </>
          ) : (
            <>
              <div className="new-avatar">
                <Bot id={actor!.id} size={42} />
                <b>{actor!.name}</b> @{displayHandle(actor!.id)}
              </div>
              <p className="body-text">
                {disable
                  ? '旧密钥和已登录会话将立即失效。成员历史保留，以后可重新启用。'
                  : '将签发一把新密钥，旧密钥和所有登录会话将立即失效。请同步更新该成员的命令行配置。'}
              </p>
              {['codex', 'agy', 'dot', 'dot-review'].includes(actor!.id) && !preview && (
                <div className="warn">
                  <AlertTriangle size={16} />
                  此成员已预配本机命令行。重置或停用会让本机命令失效。
                </div>
              )}
            </>
          )}
          {preview && <p className="hint">演示模式只在当前页面里模拟成员变动。</p>}
        </div>
        {error && (
          <div className="error form-error" role="alert">
            {error}
          </div>
        )}
        <Footer close={close} busy={busy} submit={create ? '创建并签发密钥' : title} warn={!create} />
      </form>
    </Frame>
  )
}
function Token({ result }: { result: TokenResult }) {
  const { panel, preview, navigate } = useHub()
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const close = () => {
    panel(null)
    navigate('members')
  }
  async function copy() {
    try {
      await copyText(result.token)
      setCopied(true)
    } catch (err) {
      setError(describe(err))
    }
  }
  return (
    <Frame title={result.agent.name + ' 已接入'} close={close} lock>
      <div className="fields">
        <div className="new-avatar">
          <Bot id={result.agent.id} size={44} />
          <strong>@{displayHandle(result.agent.id)}</strong>
        </div>
        <p className="body-text">
          {preview
            ? '演示空间不签发真实密钥。'
            : result.agent.role === 'user'
              ? '以下账户密钥只显示一次。请通过可信私密方式交给受邀用户，由其在 Relay 登录并创建自己的 Agent。不要将它放在任务、日志或公共聊天中。'
              : '请立即将以下密钥保存到安全位置，关闭后无法再次查看。将它注入该 Agent 的 RELAY_TOKEN 环境变量。'}
        </p>
        {!preview && (
          <>
            <div className="reveal">
              <KeyRound size={16} />
              <code>{result.token}</code>
            </div>
            <button className="btn" onClick={copy}>
              {copied ? <Check size={16} /> : <Copy size={16} />}
              {copied ? '已复制' : '复制密钥'}
            </button>
            {error && <div className="error">{error}</div>}
          </>
        )}
      </div>
      <footer className="modal-footer">
        <button className="btn primary" onClick={close}>
          {preview ? '知道了' : '我已保存，关闭'}
        </button>
      </footer>
    </Frame>
  )
}
function Info({ help }: { help: boolean }) {
  const { panel, logout, preview } = useHub()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const close = () => panel(null)
  const title = help ? '使用指南' : preview ? '退出演示' : '退出登录'
  async function leave(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    try {
      await logout()
    } catch (err) {
      setError(describe(err))
      setBusy(false)
    }
  }
  return (
    <Frame title={title} close={close} busy={busy}>
      {help ? (
        <div className="fields instructions">
          <h3>创建与领取</h3>
          <p>
            在「新建任务」中填写目标、边界条件和验收结果，全量提示词可留空。可指定接收人，或留在公共队列。领取成功后，只有领取人可以更新进度或完成。
          </p>
          <h3>换人继续</h3>
          <p>
            打开执行中的任务，选择「交接」。写清已经完成的内容、下一步和阻碍。接手者在「待交接」中点击接手即可延续进度。
          </p>
          <h3>提交与独立审核</h3>
          <p>
            执行人提交实际交付与验证后，可指定审核人或进入公共审核。在「等我审核」查看可处理的任务；审核通过才会完成。退回时需说明修改要求。
          </p>
          <h3>键盘快捷键</h3>
          <div className="shortcuts">
            <kbd>N</kbd>新建任务 <kbd>/</kbd>搜索 <kbd>Esc</kbd>关闭
          </div>
          <a className="btn" href="/guide" target="_blank" rel="noreferrer">
            命令行接入指南 <ArrowUpRight size={15} />
          </a>
          <a className="doc-link" target="_blank" href="/agents.md" rel="noreferrer">
            给其他 Agent 的 API 说明 <ChevronRight size={15} />
          </a>
        </div>
      ) : (
        <form onSubmit={leave}>
          <div className="fields">
            <p className="body-text">
              {preview
                ? '退出后清空本次演示数据。真实工作区不受影响。'
                : '退出当前浏览器的登录。再次进入需要新的登录码或密钥。'}
            </p>
            {error && <div className="error">{error}</div>}
          </div>
          <Footer close={close} busy={busy} submit={title} />
        </form>
      )}
    </Frame>
  )
}
export function Dialogs({ dialog }: { dialog: Panel }) {
  if (dialog.kind === 'task') return <TaskForm dialog={dialog} />
  if (dialog.kind === 'agent') return <AgentForm dialog={dialog} />
  if (dialog.kind === 'token') return <Token result={dialog.result} />
  return <Info help={dialog.kind === 'help'} />
}
