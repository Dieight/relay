#!/usr/bin/env node
// RelayWorkspace Relay CLI. Node.js 24+, no external packages.
import { randomUUID, createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { resolve } from 'node:path'
import { Readable } from 'node:stream'
import { parseArgs } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'

export function relayOrigin(value = process.env.RELAY_ORIGIN ?? 'https://relay.example.invalid') {
  const u = new URL(value)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
  if (
    u.username ||
    u.password ||
    u.pathname !== '/' ||
    u.search ||
    u.hash ||
    !(u.protocol === 'https:' || (loopback && u.protocol === 'http:'))
  )
    throw Error('RELAY_ORIGIN must be a plain HTTPS origin (HTTP only on loopback)')
  return u.origin
}
const base = relayOrigin() + '/api/v1'
const stages = {
  ready: '待领取',
  active: '进行中',
  blocked: '受阻',
  handoff: '待交接',
  review: '待审核',
  done: '已完成',
}
const workLabels = {
  ...stages,
  revision_waiting: '待修改',
  revision_starting: '接续中',
  revising: '修改中',
  revision_blocked: '修改受阻',
  revision_paused: '暂停接续',
  resubmission: '待重新送审',
  technical_review: '待技术审核',
  experience_review: '待体验审核',
}
function workState(t) {
  if (t.workStatus) return t.workStatus
  if (t.stage === 'review') return t.reviewPhase === 'experience' ? 'experience_review' : 'technical_review'
  if (!['active', 'blocked'].includes(t.stage)) return t.stage
  const decision =
    t.experienceReview?.round === t.review?.round && t.experienceReview?.decision === 'changes'
      ? t.experienceReview
      : t.review
  if (decision?.decision !== 'changes')
    return t.stage === 'active' && t.legacyMigration && !t.review ? 'resubmission' : t.stage
  const c = t.reviewContinuation
  if (t.stage === 'blocked') return 'revision_blocked'
  const recorded = t.revisionProgress
  if (
    recorded?.round === decision.round &&
    recorded.owner === t.owner &&
    recorded.phase === (decision === t.experienceReview ? 'experience' : 'technical')
  )
    return 'revising'
  if (
    c?.round === decision.round &&
    c.owner === t.owner &&
    c.phase === (decision === t.experienceReview ? 'experience' : 'technical')
  )
    return (
      {
        pending: 'revision_waiting',
        running: 'revision_starting',
        continued: 'revising',
        blocked: 'revision_blocked',
        cancelled: 'revision_paused',
      }[c.state] ?? 'revision_waiting'
    )
  return 'revision_waiting'
}
const levels = { low: '低', normal: '中', high: '高' }
const descLabels = { goal: '目标', constraints: '边界条件', acceptance: '验收结果' }
const descKeys = Object.keys(descLabels)
const description = ['fullPrompt', ...descKeys]
const reviewFields = ['reviewMode', 'reviewLevel', 'reviewer']
const fields = {
  create: [
    'title',
    ...description,
    'project',
    'priority',
    'to',
    'visibility',
    ...reviewFields,
    'workflow',
    'executionPlan',
    'continuationMode',
  ],
  edit: [
    'version',
    'title',
    ...description,
    'project',
    'priority',
    'to',
    ...reviewFields,
    'workflow',
    'executionPlan',
  ],
  visibility: ['version', 'visibility'],
  comment: ['text', 'replyTo', 'candidate', 'candidateCommit', 'candidateHash', 'markRead'],
  migrate: ['version', 'expectedRound', 'expectedMessageId', 'workflow', 'confirm'],
  unmigrate: ['version', 'confirm'],
  wake: ['text', 'version', 'to', 'takeover', 'wait', 'sessionMode'],
  'wake-session-reset': ['version', 'to', 'purpose', 'sessionMode', 'from'],
  claim: ['version'],
  progress: ['version', 'note', 'progress'],
  block: ['version', 'note', 'progress'],
  resume: ['version', 'note'],
  complete: ['version', 'note', 'to', 'evidence', 'experienceEntry', 'diagnosis', 'reuseEvidence'],
  submit: ['version', 'note', 'to', 'evidence', 'experienceEntry', 'diagnosis', 'reuseEvidence'],
  retargetreview: ['version', 'to'],
  approve: [
    'version',
    'note',
    'verification',
    'findings',
    'inheritChecks',
    'changeReview',
    'confirmInputs',
    'changes',
    'scopeResolutions',
  ],
  revise: [
    'version',
    'note',
    'verification',
    'findings',
    'inheritChecks',
    'changeReview',
    'confirmInputs',
    'changes',
    'scopeResolutions',
  ],
  experienceapprove: ['version', 'note', 'artifactHash', 'findings', 'experienced'],
  experiencerevise: ['version', 'note', 'artifactHash', 'findings', 'experienced'],
  scopeauthorize: ['version', 'obligationId', 'enabled', 'replacement', 'scopeReason', 'confirmScope'],
  continuationauthorize: ['version', 'enabled', 'owner', 'maxRuns'],
  continuationstart: ['version', 'returnVersion', 'automatic'],
  continuationcancel: ['version', 'returnVersion'],
  release: ['version', 'note'],
  handoff: ['version', 'done', 'next', 'context', 'to', 'progress', 'wake', 'wait', 'sessionMode'],
}
const limit = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s)
const clean = s =>
  String(s).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
const payloadLimit = 48 * 1024
// The Windows PowerShell launcher sends only fixed arguments to node.exe.
// All user arguments and optional JSON input travel in a UTF-8 envelope.
async function readUtf8(input, max, label) {
  if (input.isTTY) throw Error('请通过管道传入 ' + label)
  const chunks = []
  let size = 0
  for await (const part of input) {
    const chunk = Buffer.from(part)
    size += chunk.length
    if (size > max) throw Error(label + '最多 ' + max / 1024 + ' KiB')
    chunks.push(chunk)
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  } catch {
    throw Error(label + '必须使用有效 UTF-8')
  }
}
export async function commandInput(args, input = process.stdin) {
  if (args[0] !== '--pwsh-envelope') return { args, input }
  if (args.slice(1).some(a => a !== '--json')) throw Error('无效的 PowerShell 入口参数')
  let envelope
  try {
    envelope = JSON.parse(await readUtf8(input, 512 * 1024, 'PowerShell 参数信封'))
  } catch (e) {
    throw Error('无效的 PowerShell 参数信封：' + e.message)
  }
  if (
    !envelope ||
    typeof envelope !== 'object' ||
    !Array.isArray(envelope.args) ||
    !envelope.args.every(a => typeof a === 'string') ||
    envelope.args[0] === '--pwsh-envelope' ||
    (envelope.payload !== null && typeof envelope.payload !== 'string')
  )
    throw Error('无效的 PowerShell 参数信封字段')
  if (envelope.payload !== null && !envelope.args.some(a => ['--stdin', '--text-stdin'].includes(a)))
    throw Error('已传入管道内容，请明确使用 --stdin（JSON）或 --text-stdin（纯文本）')
  return {
    args: envelope.args,
    input: Readable.from(envelope.payload === null ? [] : [envelope.payload]),
  }
}
function allHelp(cmd) {
  return `Relay  /  ${relayOrigin()}
  ${cmd} whoami                       查看当前身份
  ${cmd} wake 12 --to agy --text "请看一下工单约束" [--session temporary|persistent|bound] [--wait 120]  唤醒一次，只读问答
  ${cmd} wakes 12 [--before 编号]       查看接收端、会话状态、授权与最近回执
  ${cmd} wake-session-reset 12 --to agy --purpose ask --session bound [--version V]  解绑/重置当前发起人的会话
  ${cmd} wake-status 唤醒编号 [--wait 120]   查单次进度，等待秒数可选
  ${cmd} wake-cancel 唤醒编号             取消未开始的请求
  定向 handoff 可加 --wake，已有交接可用 wake 12 --version V --to agy --takeover。
  执行须有管理员对本次交接的明确授权。留言和普通交接不调用模型。仅明确唤醒扣目标模型额度。
  ${cmd} agents                       查看成员标识
  ${cmd} list [available|mine|ready|active|blocked|handoff|review|reviewable|done] [--project 名称] [--visibility private|public]
  ${cmd} take [12]                    核对身份、未读，领取或继续，读取原文或三段说明
  ${cmd} show 12                      当前行动摘要。--full 完整响应（可与 --json 组合）
  ${cmd} show 12 --section instructions|sections|goal|constraints|acceptance|fullPrompt|handoff|note|history|delivery|review|experienceReview
  ${cmd} feedback 12 [--round 2] [--return-version 8]  只读本轮结果与修改项
  ${cmd} mine | patrol [--after 游标]   我的工单 / 增量变更和未读编号
  ${cmd} messages 12 [--limit 12] [--before 消息ID]  讨论预览；--full 取整页原文
  ${cmd} message 消息ID                    精确读一条原文，不标记已读；read 命令只标读
  ${cmd} comment 12 --text "已出包" --candidate-commit 完整SHA --candidate-hash SHA256  登记非正式候选
  ${cmd} comment 12 --reply-to 消息ID --mark-read --text "已核实"  回复并标记自己的对应通知
  task-board migration 12 | task-board migrate 12 --file 文件  仅所属管理员；先预览，后显式迁移\n  task-board unmigrate 12 --file 文件  撤销尚无其他工单变更的迁移（version,confirm:true）
  ${cmd} comment 12 --text "@agy 请核对结果" [--reply-to 消息ID]   留言/回复
  ${cmd} follow 12 | unfollow 12     关注或取消关注讨论
  ${cmd} inbox [unread|all] [--task 12] [--before 消息ID]   个人收件箱（默认未读）
  ${cmd} read 消息ID | read all [--task 12]   标记自己的留言通知已读
  ${cmd} next [--project 名称]         继续自己的任务，否则原子领取下一项
  ${cmd} next --another               允许另外再领一项
  ${cmd} create --title "检查构建" --goal "确认能构建" --constraints "仅本地" --acceptance "构建成功并记录输出" [--full-prompt "原文"] --project Relay --priority high [--to agy] [--visibility private|public]
  建单审核：--review-mode independent|public|self --review-level routine|oversight --reviewer ID
  原 RelayWorkspace 新建 routine/oversight 技术审核均默认有效独立 @dot-review；其他账户不继承，显式策略和旧工单不改。体验审核另行可选；self 仅原账户 @dot 建单明示，真实标注。
  ${cmd} visibility 12 --version 2 --visibility public    切换任务可见性（默认私有）
  ${cmd} claim 12 [--version 1]        领取或接手指定任务
  ${cmd} progress 12 --version 2 --progress 45 --note "单测已过"
  ${cmd} block 12 --version 3 --note "缺少测试账号"
  ${cmd} resume 12 --version 4 [--note 说明]
  ${cmd} handoff 12 --version 5 --done "单测已过" --next "验收 UI" [--context "分支信息或阻碍"] [--to agy]
  ${cmd} submit 12 --version 7 --note "交付与验证" [--to admin]   提交审核（complete 同义）
  ${cmd} list reviewable               等我审核的任务
  ${cmd} list experience | continuations  体验待审 / 持久退回接续队列
  结构化新单：create --stdin JSON 字段 workflow={structured:true,experience:{method:"preview"|"hands_on",to:"admin"}}（experience 可省略）。
  已登记项目默认在新私有定向结构化任务领取时继承；create --stdin 可用 continuationMode:"off" 仅关闭本单。executionPlan={mode:"edit"|"interactive",verification:"构建测试计划"}，计划不会直接执行命令。
  结构化送审 submit --stdin evidence={commit,artifactHash,scope,checks:[{name,status,result}]}, experienceEntry（启用体验时），diagnosis（重复问题），reuseEvidence（明确复用）。
  技术 approve/revise --stdin verification={commit,artifactHash,scope,checks}, findings=[{key,category,note}]；分类 product_blocker / test_blocker / suggestion。每项可绑定 scope、inputs:[{path,sha256}]；继承候选由服务端匹配，独立审核须 inheritChecks:[检查名],changeReview,confirmInputs:true,changes:[{path,before,after}] 核对差异及实际输入；其余项仍须当前复验。
  ${cmd} experienceapprove|experiencerevise ID --stdin {version,artifactHash,note,findings,experienced:true}     指定用户实际体验结果（通过必须确认）
  ${cmd} scopeauthorize ID --stdin {version,obligationId,enabled,replacement,scopeReason,confirmScope:true}  所属用户明确授权替换/废弃旧验收义务，仍须独审。
  approve/revise --stdin scopeResolutions:[{id,reason}]  独立核对已授权变更，替换项须本轮新测通过。
  ${cmd} continuationauthorize ID --stdin {version,enabled,owner,maxRuns}    管理员明确授权/撤销自动接续
  ${cmd} continuationstart|continuationcancel ID --stdin {version,returnVersion,automatic}  按真实轮次接续/取消（automatic 仅明确授权）。
  ${cmd} approve 12 --version 8 --note "已复核通过"
  ${cmd} revise 12 --version 8 --note "请补齐移动端截图"
  ${cmd} retargetreview 12 --version 8 --to agy       调整审核人；--to "" 回到公共审核
  ${cmd} release 12 --version 3 --note "退回原因"
  ${cmd} edit 12 --version 1 --title "新标题"
  --json 机器可读结果   --key ID 写入幂等键   --after ID 列表翻页   --before 序号 历史翻页
  --stdin 通过标准输入传入任务写入字段的 JSON 对象，适合多行交接与带引号的内容。
  --file PATH 从 UTF-8 JSON 文件读取同样的字段（不可与 --stdin 并用）。
  PowerShell 本机命令使用原生 .ps1 入口，可直接传入多行变量；也可将哈希表或 ConvertTo-Json -Compress 管道接 --stdin。
  Markdown "- 第一条" 起头的正文可直接传；字面量单个旗标如 "--json" 请用 --note=--json 或 JSON。
  若 Get-Command 显示 .cmd 或直接运行 .cmd，正文须走 --stdin / --file；新本机 .cmd 会拒绝直接正文旗标，防止静默截断。
  写入时核对服务端回执中的文本；若回执不一致返回非零退出码及请求键，请协调核实而非重复写入。
  JSON 请求总上限 48 KiB，字段长度另有限制；不会自动截断正文。
版本以最近一次返回为准。遇到 409 时先 show 阅读最新记录。非本机接入请将独立密钥放入 RELAY_TOKEN。`
}
function help(cmd, topic) {
  const topics = 'review（审核） / wake（唤醒） / admin（管理） / inbox（讨论） / input（输入） / all（全集）'
  const extra = '纯文本正文用 --text-file PATH 或管道 --text-stdin；JSON 保留 --file PATH / --stdin。'
  const box =
    '定向先用 inbox unread --task T；跨工单默认按本页任务分组，可加 --limit 1..50、--before 消息ID、--group-by task 按工单总数分页，none 按通知。原文 inbox unread --task T --full。所有查看均不标读。'
  if (!topic)
    return [
      'Relay · 常用命令',
      cmd + ' whoami  /  ' + cmd + ' take [T]     核对身份、领取或续办',
      cmd + ' show T                           当前状态和下一步',
      cmd + ' feedback T                       只读本轮审核结论',
      cmd + ' inbox unread --task T            本工单未读；跨工单默认按页分组',
      cmd + ' comment T --text-file 正文.txt    多行交付留言；候选另加 --candidate-commit / --candidate-hash',
      cmd + ' progress T --version V --progress N --note "进展"',
      cmd + ' submit T --file 交付.json         正式送审',
      cmd + ' help <分组>  ' + topics,
    ].join('\n')
  if (topic === 'all') return allHelp(cmd) + '\n' + extra + '\n' + box
  const lines = allHelp(cmd).split('\n')
  const match = {
    review:
      /submit|reviewable|审核|approve|revise|feedback|scopeauthorize|scopeResolutions|migrat|experienceEntry|--candidate/,
    wake: /wake|唤醒|continuation|接续|executionPlan/,
    admin:
      /task-board|scopeauthorize|continuationauthorize|retargetreview|visibility|权限|--review-mode|--review-level/,
    inbox: /\b(?:inbox|messages|message|comment|follow|read)\b|巡检|patrol/,
    input: /--stdin|--file|PowerShell|Markdown|回执不一致|48 KiB/,
  }[topic]
  if (!(match instanceof RegExp)) throw Error('未知帮助分组；可用：' + topics)
  return [
    'Relay / ' + topic,
    ...lines.filter(line => match.test(line)),
    ...(['input', 'inbox'].includes(topic) ? [extra] : []),
    ...(topic === 'inbox' ? [box] : []),
  ].join('\n')
}
export async function api(token, path, body, key) {
  if (!process.env.RELAY_ORIGIN)
    throw Error('Set RELAY_ORIGIN to your own instance before using the network CLI')
  if (!/^rl_[a-f0-9]{64}$/.test(token ?? ''))
    throw new Error('缺少有效的 Relay 密钥，请检查 RELAY_TOKEN 或本机身份。')
  if (!/^\/[a-z0-9/-]+(\?[^#]*)?$/.test(path)) throw new Error('无效的 API 路径')
  const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    if (key) headers['Idempotency-Key'] = key
  }
  const retriable =
    body === undefined || (key && !path.startsWith('/agents') && !path.startsWith('/accounts'))
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(base + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        redirect: 'error',
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(16000),
      })
      if (response.status >= 500 && retriable && attempt < 2) {
        await response.body?.cancel()
        await delay(400 * (attempt + 1))
        continue
      }
      const result = await response.json()
      if (!response.ok) {
        throw Object.assign(new Error(result.error?.message || 'HTTP ' + response.status), {
          code: result.error?.code || 'http_error',
          status: response.status,
        })
      }
      return result
    } catch (err) {
      if (err.status) throw err
      if (!retriable || attempt === 2) {
        const suffix = err.cause?.code ? ' (' + err.cause.code + ')' : ''
        throw new Error('无法连接 ' + relayOrigin() + suffix + (key ? '，重试原请求请附加 --key ' + key : ''))
      }
      await delay(400 * (attempt + 1))
    }
  }
}
function line(t) {
  const user = t.owner ? '@' + t.owner : t.target ? '→ @' + t.target : '公共队列'
  const experience = t.stage === 'review' && t.reviewPhase === 'experience'
  const reviewer =
    t.stage === 'review'
      ? experience
        ? '  体验：@' + t.experienceReview?.to
        : '  审核：' + (t.review?.mode === 'self' ? '明确自审' : t.review?.to ? '@' + t.review.to : '公共')
      : ''
  return `#${t.id} v${t.version}  ${t.title}  [${t.project} · ${levels[t.priority]} · ${t.visibility === 'public' ? '公开' : '私有'}]  ${experience ? '待体验审核' : stages[t.stage]} ${t.progress}%  ${user}${reviewer}`
}
function details(result) {
  const { task: t } = result
  if (!t) return '当前没有可领取的任务。'
  const parts = [line(t)]
  if (t.fullPrompt) parts.push('全量提示词\n' + t.fullPrompt)
  if (descKeys.every(k => typeof t[k] === 'string' && t[k].trim())) {
    for (const k of descKeys) parts.push(descLabels[k] + '  ' + t[k])
    if (t.legacyBrief) parts.push('旧版描述原文\n' + t.legacyBrief)
  } else if (t.brief) parts.push('旧版描述\n' + t.brief)
  if (t.reviewPlan) {
    const p = t.reviewPlan
    parts.push(
      '建单验收  ' +
        (p.level === 'oversight' ? '指定验收 · ' : '普通 · ') +
        (p.mode === 'self'
          ? '明确自审'
          : p.mode === 'public'
            ? '公共审核'
            : p.to
              ? '独立 @' + p.to
              : '独立（待指定）'),
    )
  }
  if (t.review) {
    const r = t.review
    parts.push(
      '第 ' +
        r.round +
        ' 轮审核 · ' +
        (r.mode === 'self' ? '明确自审（非独立）' : r.to ? '@' + r.to : '公共审核') +
        ' · 由 @' +
        r.by +
        ' 送审',
      '实际交付与验证  ' + r.summary,
    )
    if (r.decision)
      parts.push(
        (r.decision === 'approved' ? '审核通过' : '退回修改') + '  @' + r.decidedBy + '  ' + r.feedback,
      )
    if (r.evidence) parts.push('提交证据 ' + JSON.stringify(r.evidence))
    if (r.verification) parts.push('独立核验证据 ' + JSON.stringify(r.verification))
    if (r.findings?.length) parts.push('审核问题 ' + JSON.stringify(r.findings))
    if (r.diagnosis) parts.push('专项诊断 ' + r.diagnosis)
    if (r.reusedFromRound) parts.push('复用第 ' + r.reusedFromRound + ' 轮相同证据')
    if (r.reuseCandidates?.length && !r.decision)
      parts.push('待独立确认的逐项复用候选 ' + JSON.stringify(r.reuseCandidates))
    if (r.reuseExpectedChanges?.length && !r.decision)
      parts.push('已知输入变化（必须独立核对） ' + JSON.stringify(r.reuseExpectedChanges))
    if (r.inheritedChecks?.length) parts.push('已确认继承的证据 ' + JSON.stringify(r.inheritedChecks))
    if (r.obligationResolutions?.length)
      parts.push('本轮解除的验收义务 ' + JSON.stringify(r.obligationResolutions))
  }
  if (t.experienceReview) {
    const x = t.experienceReview
    parts.push(
      '体验审核 第 ' + x.round + ' 轮 @' + x.to + ' · ' + (x.decision ?? '待体验'),
      (x.method === 'preview' ? '网页预览 ' : '实机体验 ') + x.entry,
      '体验产物 SHA-256 ' + x.artifactHash,
    )
    if (x.feedback) parts.push(x.feedback)
    if (x.findings?.length) parts.push('体验问题 ' + JSON.stringify(x.findings))
  }
  if (t.reviewObligations?.length) parts.push('未解决验收义务 ' + JSON.stringify(t.reviewObligations))
  if (t.reviewScopeGrants?.length) parts.push('用户范围授权（待独审） ' + JSON.stringify(t.reviewScopeGrants))
  if (t.reviewContinuation) {
    const c = t.reviewContinuation
    parts.push(
      '退回接续 ' +
        c.state +
        ' @' +
        c.owner +
        ' · round ' +
        c.round +
        ' · returnVersion ' +
        c.returnVersion +
        (c.diagnostic ? ' · 需专项诊断' : ''),
    )
  }
  if (t.continuationGrant)
    parts.push(
      '自动接续授权 @' +
        t.continuationGrant.owner +
        ' · 剩余 ' +
        t.continuationGrant.remaining +
        ' · 到期 ' +
        new Date(t.continuationGrant.expiresAt).toLocaleString(),
    )
  if (t.handoff) {
    const h = t.handoff
    parts.push(
      '最近交接  @' + h.from + ' · ' + new Date(h.at).toLocaleString(),
      '已完成  ' + h.done,
      '下一步  ' + h.next,
    )
    if (h.context) parts.push('阻碍与参考  ' + h.context)
  }
  if (t.blocker) parts.push('当前阻碍  ' + t.blocker)
  if (t.note && t.note !== t.blocker) parts.push('最新说明  ' + t.note)
  if (result.events) {
    parts.push('\n历史记录')
    for (const e of result.events) {
      parts.push(
        new Date(e.at).toLocaleString() +
          '  @' +
          e.by +
          '  ' +
          e.kind +
          (e.reviewRound
            ? ' 第 ' + e.reviewRound + ' 轮' + (e.reviewMode === 'self' ? ' · 明确自审' : '')
            : '') +
          (e.progress === null ? '' : ' ' + e.progress + '%') +
          (e.kind === 'submit' || e.kind === 'retargetreview'
            ? ' → ' + (e.target ? '@' + e.target : '公共审核')
            : '') +
          (e.message ? '  ' + e.message : ''),
      )
      if (e.handoff)
        parts.push(
          '  → ' +
            (e.target || '公共队列') +
            '  ' +
            e.handoff.done +
            ' / ' +
            e.handoff.next +
            '  ' +
            e.handoff.context,
        )
    }
    if (result.before) parts.push('更早记录  --before ' + result.before)
  }
  return parts.join('\n')
}
function discussionLine(m) {
  return (
    '#' +
    m.id +
    ' 工单 #' +
    m.taskId +
    (m.system ? ' Relay系统通知 · 第' + m.system.round + '轮' : ' @' + m.author) +
    ' · ' +
    new Date(m.createdAt).toLocaleString() +
    (m.replyTo ? ' · 回复 #' + m.replyTo : '') +
    '\n' +
    (m.text ?? m.preview ?? '')
  )
}
function wakeLine(w) {
  const labels = {
    waiting: '待授权',
    queued: '待接收',
    running: '运行中',
    replied: '已回应',
    failed: '未成功',
    expired: '已过期',
    cancelled: '已取消',
  }
  return [
    '唤醒 #' +
      w.id +
      ' · 工单 #' +
      w.taskId +
      ' · @' +
      w.sender +
      ' → @' +
      w.target +
      ' · ' +
      (w.continuation ? '回退接续' : w.mode === 'takeover' ? '接手执行' : '只读问答') +
      ' · ' +
      { temporary: '临时会话', persistent: '持久会话', bound: '已绑定会话' }[w.sessionMode ?? 'temporary'] +
      ' · ' +
      (labels[w.state] ?? w.state),
    w.text,
    w.result,
  ]
    .filter(Boolean)
    .join('\n')
}
function render(result) {
  if (result.wake) return (result.replayed ? '已复用先前的请求。\n' : '') + wakeLine(result.wake)
  if (result.wakes)
    return [
      result.targets
        .map(
          t =>
            '@' +
            t.id +
            ' ' +
            (t.online ? '在线' : t.paired ? '离线' : '未配对') +
            (t.sessions?.length
              ? ' · ' +
                t.sessions
                  .map(
                    s =>
                      (s.sender ? '@' + s.sender + ' ' : '') +
                      (s.purpose === 'ask' ? '问答' : '接手') +
                      ' ' +
                      (s.mode === 'bound' ? '已绑定' : '持久') +
                      (s.expiresAt ? ' 至 ' + new Date(s.expiresAt).toLocaleString() : ''),
                  )
                  .join('、')
              : ''),
        )
        .join('  '),
      result.grant
        ? '接手授权 @' +
          result.grant.from +
          ' → @' +
          result.grant.to +
          ' · 有效至 ' +
          new Date(result.grant.expiresAt).toLocaleString()
        : '',
      result.continuationNeedsSession ? '自动接续等待唯一有效原执行会话（待办保留，不会替换临时会话）' : '',
      ...result.wakes.map(wakeLine),
      result.wakes.length ? '' : '暂无唤醒记录',
      result.before ? '更早记录 --before ' + result.before : '',
    ]
      .filter(Boolean)
      .join('\n\n')
  if (result.updated === true) return '已解除会话路由；原模型会话与历史保留。'
  if (result.messages)
    return (
      (result.following ? '已关注讨论\n' : '未关注讨论\n') +
      (result.messages.map(discussionLine).join('\n\n') || '暂无留言') +
      (result.before ? '\n更早留言 --before ' + result.before : '')
    )
  if (result.items)
    return (
      (typeof result.scopeUnread === 'number' && result.scopeUnread !== result.unread
        ? '当前范围未读 ' + result.scopeUnread + '，全部未读 ' + result.unread
        : '未读消息 ' + result.unread) +
      '\n' +
      (result.items
        .map(
          i =>
            '[' +
            (i.readAt === null ? '未读' : '已读') +
            '][' +
            ({
              mention: '提及',
              reply: '回复',
              follow: '关注',
              participant: '相关工单',
              technical_review: '待技术审核',
              experience_review: '待体验审核',
              review_return: '审核退回',
            }[i.reason] || i.reason) +
            '] ' +
            i.title +
            '\n' +
            discussionLine(i.message),
        )
        .join('\n\n') || '此范围没有消息') +
      (result.before ? '\n更早消息 --before ' + result.before : '')
    )
  if (result.preview === true && result.expectedRound !== undefined) return JSON.stringify(result)
  if (result.message?.id && result.notified === undefined) return discussionLine(result.message)
  if (result.message?.id)
    return (
      (result.replayed ? '已复用原留言，未重复发送\n' : '留言已发送\n') +
      discussionLine(result.message) +
      '\n通知 ' +
      result.notified +
      ' 位成员'
    )
  if (result.read) return '留言通知 #' + result.messageId + ' 已读，未读 ' + result.unread
  if (result.marked !== undefined) return '已标记 ' + result.marked + ' 条，未读 ' + result.unread
  if (result.following !== undefined)
    return '工单 #' + result.taskId + (result.following ? ' 已关注' : ' 已取消关注')
  if (result.me) return result.me.name + '  @' + result.me.id + '  ' + result.me.role
  if (result.actors)
    return result.actors.map(a => a.name + '  @' + a.id + (a.active ? '' : '  已停用')).join('\n')
  if (result.tasks)
    return (
      (result.tasks.map(line).join('\n') || '没有符合条件的任务') +
      (result.after ? '\n下一页  --after ' + result.after : '')
    )
  return (
    (result.replayed ? '已复用原请求结果，请先核对当前版本。\n' : '') +
    (result.resumed ? '继续已有任务\n' : '') +
    details(result)
  )
}
function num(value, label, min = 1) {
  if (!/^\d+$/.test(value ?? '') || !Number.isSafeInteger(Number(value)) || Number(value) < min)
    throw new Error('请提供正确的' + label)
  return Number(value)
}
async function fieldsFromPipe(input, action, flags) {
  const allowed = fields[action]
  if (!Array.isArray(allowed)) throw new Error('--stdin 只适用于创建和更新任务')
  const guide = action + ' 允许字段：' + allowed.join(', ')
  const source = await readUtf8(input, payloadLimit, 'JSON 输入')
  let parsed
  try {
    parsed = JSON.parse(source)
  } catch (err) {
    const position = /(?:position|at position) (\d+)/i.exec(String(err.message))?.[1]
    throw new Error(
      '无效的 UTF-8 JSON 对象' +
        (position ? '（字符偏移 ' + position + '）' : '') +
        '；' +
        guide +
        (action === 'comment' ? '。纯文本留言用 --text-file 或 --text-stdin。' : ''),
    )
  }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object')
    throw new Error('输入必须是 JSON 对象；' + guide)
  const unknown = Object.keys(parsed).filter(key => !allowed.includes(key))
  if (unknown.length)
    throw new Error(
      action +
        ' 不支持字段：' +
        unknown.map(key => JSON.stringify(key)).join(', ') +
        '；' +
        guide +
        (unknown.includes('brief') ? '；brief 已只读；请改用 goal、constraints、acceptance' : ''),
    )
  for (const [key, value] of Object.entries(parsed)) {
    if (Object.hasOwn(flags, key)) throw new Error('命令行与标准输入重复指定了 ' + key)
    if (
      typeof value !== 'string' &&
      !(
        [
          'version',
          'progress',
          'replyTo',
          'wait',
          'returnVersion',
          'maxRuns',
          'expectedRound',
          'expectedMessageId',
        ].includes(key) && Number.isSafeInteger(value)
      ) &&
      !(
        [
          'wake',
          'takeover',
          'reuseEvidence',
          'enabled',
          'automatic',
          'experienced',
          'confirmInputs',
          'confirmScope',
          'confirm',
          'markRead',
        ].includes(key) && typeof value === 'boolean'
      ) &&
      !(
        ['workflow', 'evidence', 'verification', 'executionPlan', 'candidate'].includes(key) &&
        value &&
        typeof value === 'object' &&
        !Array.isArray(value)
      ) &&
      !(['findings', 'inheritChecks', 'changes', 'scopeResolutions'].includes(key) && Array.isArray(value))
    ) {
      throw new Error('字段格式不正确 ' + key)
    }
    flags[key] = value
  }
}
// Node's parseArgs treats even a single argv item such as "- first bullet\n..."
// as an ambiguous option argument despite the shell having preserved it.
// Attach obviously literal dash-prefixed text to its typed string option.
// For actual option-shaped tokens, preserve strict missing-value validation:
// callers wanting literal "--json" etc. can use --note=--json or JSON input.
export function literalStringOptions(args, options) {
  const normalized = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') return [...normalized, ...args.slice(i)]
    const match = /^--([a-z][a-z0-9-]*)$/.exec(arg)
    if (match && options[match[1]]?.type === 'string' && i + 1 < args.length) {
      const next = args[i + 1]
      const optionLike = next === '--' || /^--?[a-z0-9][a-z0-9-]*(?:=[^\r\n]*)?$/i.test(next)
      if (next.startsWith('-') && !optionLike) {
        normalized.push(arg + '=' + next)
        i++
        continue
      }
      // Ordinary values must be skipped too, so text that happens to be
      // identical to a flag is never interpreted at a later position.
      if (!next.startsWith('-')) {
        normalized.push(arg, next)
        i++
        continue
      }
    }
    normalized.push(arg)
  }
  return normalized
}
function compactTask(t, detail = false) {
  const { id, version, stage, progress, title, owner, target, archived, reviewPhase } = t
  const c = t.reviewContinuation
  const returned =
    t.returned ??
    (c && ['pending', 'running', 'blocked'].includes(c.state)
      ? { round: c.round, phase: c.phase, state: c.state, returnVersion: c.returnVersion }
      : undefined)
  return {
    id,
    version,
    stage,
    workStatus: workState(t),
    progress,
    title,
    owner: owner || undefined,
    target: target || undefined,
    archived: archived || undefined,
    returned,
    ...(t.formalReview ? { formalReview: t.formalReview } : {}),
    ...(t.continuation ? { continuation: t.continuation } : {}),
    ...(detail && t.nextAction ? { nextAction: t.nextAction } : {}),
    ...(detail && 'reportedCandidate' in t ? { reportedCandidate: t.reportedCandidate } : {}),
    ...(stage === 'review'
      ? {
          reviewPhase,
          reviewer: t.reviewer ?? (reviewPhase === 'experience' ? t.experienceReview?.to : t.review?.to),
        }
      : {}),
    ...(detail
      ? {
          project: t.project,
          priority: t.priority,
          visibility: t.visibility,
          reviewPlan: t.reviewPlan,
          workflow: t.workflow,
          wakeReceipt: t.wakeReceipt,
          note: t.note ? limit(t.note, 140) : undefined,
        }
      : {}),
  }
}
function compactResult(action, raw, body, section, pageLimit = 12) {
  const t = raw.task
  if (action === 'list' && raw.tasks) return { tasks: raw.tasks.map(t => compactTask(t)), after: raw.after }
  if (action === 'show' && t) {
    // A pre-upgrade server can ignore ?view. Still project its complete reply locally.
    if (section === 'history') return { events: raw.events, before: raw.before }
    if (section === 'delivery')
      return {
        round: t.review?.round,
        summary: t.review?.summary,
        evidence: t.review?.evidence,
        experienceEntry: t.review?.experienceEntry,
        diagnosis: t.review?.diagnosis,
      }
    if (section === 'instructions' || section === 'sections') return instructions(t, section === 'sections')
    if (section) return { [section]: t[section] ?? null }
    return {
      task: {
        ...compactTask(t, true),
        ...(!('reportedCandidate' in t) && t.stage === 'review'
          ? { reviewContext: 'unavailable_on_server' }
          : {}),
      },
    }
  }
  const receipt = { ok: true, seq: raw.seq, replayed: raw.replayed }
  if (action === 'messages' && raw.messages) {
    // Older servers may ignore view=summary and return an entire page.
    return {
      ...raw,
      before: raw.messages.length > pageLimit ? raw.messages[pageLimit - 1].id : raw.before,
      messages: raw.messages.slice(0, pageLimit).map(m => {
        if (!('text' in m)) return m
        const chars = Array.from(m.text.replace(/\s+/gu, ' ').trim())
        return {
          id: m.id,
          taskId: m.taskId,
          author: m.author,
          createdAt: m.createdAt,
          visibility: m.visibility,
          replyTo: m.replyTo,
          preview: chars.length > 72 ? chars.slice(0, 71).join('') + '…' : chars.join(''),
          ...(m.candidate ? { candidate: m.candidate } : {}),
        }
      }),
    }
  }
  if (action === 'comment' && raw.message)
    return {
      ...receipt,
      message: {
        id: raw.message.id,
        taskId: raw.message.taskId,
        replyTo: raw.message.replyTo,
        author: raw.message.author,
        visibility: raw.message.visibility,
        ...(raw.message.candidate ? { candidate: raw.message.candidate } : {}),
        sha256: raw.message.sha256 ?? createHash('sha256').update(raw.message.text, 'utf8').digest('hex'),
        bytes: raw.message.bytes ?? Buffer.byteLength(raw.message.text, 'utf8'),
      },
      ...(raw.markedReplyRead !== undefined ? { markedReplyRead: raw.markedReplyRead } : {}),
      notified: raw.notified,
    }
  if ((action === 'claim' || action === 'next') && t) {
    const task = compactTask(t, true)
    if (t.note && !task.returned) task.note = t.note
    if (task.returned) delete task.note
    return {
      ...receipt,
      resumed: raw.resumed,
      task: {
        ...task,
        ...instructions(t),
        handoff: t.handoff || undefined,
        executionPlan: t.executionPlan,
        continuationGrant: t.continuationGrant,
      },
    }
  }
  if (body && t) {
    const { id, version, stage, progress, owner, target, reviewPhase } = t
    return {
      ...receipt,
      task: {
        id,
        version,
        stage,
        workStatus: workState(t),
        progress,
        owner,
        target,
        reviewPhase,
        reviewPlan: ['create', 'edit'].includes(action) ? t.reviewPlan : undefined,
        review: t.review
          ? {
              round: t.review.round,
              to: t.review.to,
              decision: t.review.decision,
              decidedBy: t.review.decidedBy,
            }
          : undefined,
        visibility: t.visibility,
      },
      ...(raw.wake ? { wake: { id: raw.wake.id, state: raw.wake.state } } : {}),
    }
  }
  return raw
}
// Prune locally too: older Workers ignore both limit and view=preview.
function inboxOutput(page, limit, full, grouped) {
  const items = page.items.slice(0, limit)
  const before = page.items.length > limit ? items.at(-1).message.id : page.before
  if (full) return { ...page, items, before }
  if (grouped && page.groupScope === 'tasks' && Array.isArray(page.groups))
    return { ...page, items, before, groups: page.groups.slice(0, limit) }
  const groups = new Map()
  const short = items.map(i => {
    const m = i.message
    if (grouped) {
      const g = groups.get(i.taskId) ?? {
        taskId: i.taskId,
        title: i.title,
        pageCount: 0,
        latestMessageId: m.id,
      }
      g.pageCount++
      groups.set(i.taskId, g)
    }
    const s = m.preview ?? m.text ?? ''
    const points = grouped ? [] : Array.from(s.replace(/\s+/gu, ' ').trim())
    return {
      taskId: i.taskId,
      title: i.title,
      reason: i.reason,
      readAt: i.readAt,
      message: {
        id: m.id,
        taskId: i.taskId,
        author: m.author,
        createdAt: m.createdAt,
        ...(m.system ? { system: m.system } : {}),
        ...(!grouped
          ? { preview: points.length > 72 ? points.slice(0, 71).join('') + '…' : points.join('') }
          : {}),
      },
    }
  })
  return {
    items: short,
    unread: page.unread,
    scopeUnread: page.scopeUnread,
    before,
    ...(grouped ? { groups: [...groups.values()] } : {}),
  }
}
function instructions(t, sectionsOnly = false) {
  if (!sectionsOnly && t.fullPrompt?.trim()) return { fullPrompt: t.fullPrompt }
  return t.goal ? { goal: t.goal, constraints: t.constraints, acceptance: t.acceptance } : { brief: t.brief }
}
function shortLine(t) {
  return [
    '#' + t.id,
    'v' + t.version,
    t.archived ? '已归档' : (workLabels[workState(t)] ?? stages[t.stage]),
    t.progress + '%',
    t.owner && '@' + t.owner,
    t.target && '→ @' + t.target,
    t.reviewer && (t.reviewPhase === 'experience' ? '体验 @' : '审核 @') + t.reviewer,
    t.returned && '退回第' + t.returned.round + '轮 · feedback ' + t.id,
    t.title,
  ]
    .filter(Boolean)
    .join(' ')
}
function compactText(r, section) {
  if (section)
    return Object.values(r).every(v => typeof v === 'string')
      ? Object.entries(r)
          .map(([k, v]) => (descLabels[k] ? descLabels[k] + '：' + v : v))
          .join('\n')
      : JSON.stringify(r)
  if (r.groups || (r.items && r.unread !== undefined && !r.changes))
    return [
      r.scopeUnread === undefined || r.scopeUnread === r.unread
        ? '未读消息 ' + r.unread
        : '当前范围未读 ' + r.scopeUnread + '，全部未读 ' + r.unread,
      ...(r.groups
        ? r.groups.map(
            g =>
              '#' +
              g.taskId +
              ' ' +
              g.title +
              (r.groupScope === 'tasks'
                ? ' · 共 ' + g.count + ' 条（未读 ' + g.unread + '）'
                : ' · 本页 ' + g.pageCount + ' 条') +
              ' · 最新消息 #' +
              g.latestMessageId,
          )
        : r.items.map(
            i =>
              '消息 #' +
              i.message.id +
              ' · 工单 #' +
              i.taskId +
              ' · ' +
              i.reason +
              ' · ' +
              (i.message.preview ?? ''),
          )),
      !r.items.length && '此范围没有消息',
      r.before && '下一页 --before ' + r.before,
      r.items.length > 0 &&
        (r.groups
          ? '读指定工单：inbox unread --task T；读原文加 --full。--group-by task 可按工单总数浏览。'
          : 'message 消息ID 可读一条原文。'),
    ]
      .filter(Boolean)
      .join('\n')
  if (r.decision)
    return [
      '第' +
        r.round +
        '轮' +
        (r.phase === 'technical' ? '技术' : '体验') +
        (r.decision === 'changes' ? '退回' : '通过'),
      r.feedback,
      ...r.findings.map(f => f.key + ' (' + f.category + ') ' + f.note),
      r.diagnostic && '同一问题重复退回，请先复现并查明根因。',
    ]
      .filter(Boolean)
      .join('\n')
  if (r.changes)
    return [
      '游标 ' + r.cursor + (r.more ? ' · 继续 --after ' + r.cursor : '') + ' · 未读 ' + r.unread,
      ...r.changes.map(shortLine),
      ...r.items.map(i => '消息 #' + i.id + ' 工单 #' + i.taskId + ' ' + i.reason),
      ...(r.notices ?? []).map(n => '终审通知待核对 #' + n.taskId + ' v' + n.version + ' ' + n.reason),
    ].join('\n')
  if (r.tasks)
    return (
      [...r.tasks.map(shortLine), r.after && '下一页 --after ' + r.after].filter(Boolean).join('\n') ||
      '没有符合条件的任务'
    )
  if (r.ok && r.message)
    return (r.replayed ? '已复用' : '已发送') + '留言 #' + r.message.id + ' · 工单 #' + r.message.taskId
  if (!r.task) return render(r)
  const t = r.task
  return [
    r.replayed ? '已复用原回执，请核对当前版本' : r.resumed ? '继续已有任务' : r.ok && '成功',
    shortLine(t) + (r.seq ? ' · 记录 #' + r.seq : ''),
    r.wake && '唤醒 #' + r.wake.id + ' ' + r.wake.state,
    t.formalReview &&
      '正式审核 r' +
        t.formalReview.round +
        ' · ' +
        t.formalReview.phase +
        ' · ' +
        ({ approved: '技术已通过', changes: '技术退回' }[t.formalReview.technicalDecision] ?? '待技术决定') +
        (t.formalReview.phase === 'experience'
          ? ' · ' +
            ({ approved: '体验已通过', changes: '体验退回' }[t.formalReview.experienceDecision] ??
              '待实际体验')
          : '') +
        (t.formalReview.source === 'legacy_submission_text' ? ' · 旧送审原文标注，未绑定' : '') +
        ' ' +
        [t.formalReview.commit, t.formalReview.artifactHash].filter(Boolean).join(' / '),
    t.nextAction && '下一步：' + t.nextAction,
    t.reviewContext === 'unavailable_on_server' && '旧服务端未提供正式候选摘要，请用 show --full 核实',
    t.reportedCandidate &&
      '执行者留言中的候选线索（非正式） #' +
        t.reportedCandidate.messageId +
        ' ' +
        [t.reportedCandidate.commit, t.reportedCandidate.artifactHash].filter(Boolean).join(' / ') +
        (t.reportedCandidate.stale
          ? ' · 已落后：之后有 ' +
            t.reportedCandidate.newerMessages +
            ' 条留言，最新 #' +
            t.reportedCandidate.latestMessageId +
            '；先核对讨论，执行者可用 comment --candidate-commit / --candidate-hash 更新。'
          : ''),
    t.continuation &&
      '自动接续授权 ' +
        t.continuation.state +
        (t.continuation.owner ? ' @' + t.continuation.owner + ' · 剩余 ' + t.continuation.remaining : ''),
    t.reviewPlan?.mode === 'self' ? '明确自审' : t.reviewPlan?.to && '独立审核 @' + t.reviewPlan.to,
    t.fullPrompt || t.brief,
    ...descKeys.filter(k => t[k]).map(k => descLabels[k] + '：' + t[k]),
    t.handoff && [t.handoff.done, t.handoff.next, t.handoff.context].filter(Boolean).join('\n'),
    t.executionPlan?.verification,
    t.note,
    r.session?.message,
    r.inbox && '未读 ' + r.inbox.unread + (r.inbox.unread ? ' · inbox unread' : ''),
  ]
    .filter(Boolean)
    .join('\n')
}
export async function run(args, getToken, cmd = 'node relay.mjs', runtime = {}) {
  const { send = api, write = console.log, input = process.stdin } = runtime
  const options = {}
  for (const key of [
    'version',
    'title',
    'brief', // recognized only to return a migration hint
    ...descKeys,
    'full-prompt',
    'review-mode',
    'review-level',
    'reviewer',
    'project',
    'priority',
    'visibility',
    'to',
    'progress',
    'note',
    'next',
    'done',
    'context',
    'key',
    'after',
    'before',
    'text',
    'reply-to',
    'wait',
    'task',
    'session',
    'purpose',
    'from',
    'file',
    'text-file',
    'group-by',
    'experience-entry',
    'diagnosis',
    'artifact-hash',
    'return-version',
    'owner',
    'max-runs',
    'section',
    'round',
    'limit',
    'candidate-commit',
    'candidate-hash',
  ]) {
    options[key] = { type: 'string' }
  }
  for (const key of [
    'json',
    'full',
    'another',
    'help',
    'archived',
    'stdin',
    'text-stdin',
    'takeover',
    'wake',
    'reuse-evidence',
    'automatic',
    'mark-read',
  ])
    options[key] = { type: 'boolean' }
  const {
    values: v,
    positionals: [requested, argument, ...extra],
    tokens,
  } = parseArgs({ args: literalStringOptions(args, options), allowPositionals: true, options, tokens: true })
  const take = requested === 'take'
  const action = take ? (argument ? 'claim' : 'next') : requested === 'mine' ? 'list' : requested
  const arg = requested === 'mine' ? 'mine' : argument
  const seen = new Set()
  for (const token of tokens) {
    if (token.kind !== 'option') continue
    if (seen.has(token.name)) throw Error('重复指定 --' + token.name)
    seen.add(token.name)
  }
  if (!action || v.help || action === 'help') {
    if (extra.length) throw Error('help 仅接受一个分组名')
    write(help(cmd, action === 'help' ? argument : undefined))
    return
  }
  if (extra.length) throw new Error('多余参数，请用引号包住带空格的文字')
  if (requested === 'mine' && argument) throw Error('mine 不接受其他筛选名称')
  const full = v.full
  delete v.full
  const section = v.section ?? (action === 'show' && v.before && !full ? 'history' : undefined)
  if (
    section !== undefined &&
    (action !== 'show' ||
      full ||
      ![
        'instructions',
        'sections',
        ...description,
        'brief',
        'handoff',
        'note',
        'workflow',
        'history',
        'delivery',
        'review',
        'experienceReview',
      ].includes(section))
  )
    throw Error('请单独使用 show ID --section 章节名，或 --full')
  if (v.round !== undefined && action !== 'feedback') throw Error('--round 只用于 feedback')
  if ('brief' in v) throw new Error('--brief 已只读；请改用 --goal、--constraints、--acceptance')
  if ('full-prompt' in v) {
    v.fullPrompt = v['full-prompt']
    delete v['full-prompt']
  }
  for (const [flag, key] of [
    ['review-mode', 'reviewMode'],
    ['review-level', 'reviewLevel'],
    ['session', 'sessionMode'],
    ['experience-entry', 'experienceEntry'],
    ['artifact-hash', 'artifactHash'],
    ['return-version', 'returnVersion'],
    ['max-runs', 'maxRuns'],
    ['mark-read', 'markRead'],
    ['candidate-commit', 'candidateCommit'],
    ['candidate-hash', 'candidateHash'],
    ['reuse-evidence', 'reuseEvidence'],
  ])
    if (flag in v) {
      v[key] = v[flag]
      delete v[flag]
    }
  if ('reply-to' in v) {
    v.replyTo = v['reply-to']
    delete v['reply-to']
  }
  if (
    [v.stdin, v.file !== undefined, v['text-stdin'], v['text-file'] !== undefined].filter(Boolean).length > 1
  )
    throw Error('--stdin / --file / --text-stdin / --text-file 不可同时使用')
  if (v['text-stdin'] || v['text-file'] !== undefined) {
    const primary = ['text', 'note'].find(
      key => Object.hasOwn(fields, action) && fields[action].includes(key),
    )
    if (!primary)
      throw Error('此命令没有可由 --text-file / --text-stdin 填写的单一正文；请用 --file / --stdin JSON')
    if (Object.hasOwn(v, primary)) throw Error('重复指定正文：' + primary)
    if (v['text-file'] === '') throw Error('请提供 UTF-8 纯文本文件路径')
    v[primary] = await readUtf8(
      v['text-stdin'] ? input : createReadStream(v['text-file']),
      payloadLimit,
      '正文',
    )
    delete v['text-stdin']
    delete v['text-file']
  }
  if (v.stdin || v.file !== undefined) {
    if (v.file !== undefined && (!v.file || !Object.hasOwn(fields, action)))
      throw Error('--file 只适用于创建和更新任务，请提供 JSON 文件路径')
    const source = v.file === undefined ? input : createReadStream(v.file)
    await fieldsFromPipe(source, action, v)
    delete v.file
  }
  if ('wake' in v && (action !== 'handoff' || v.wake !== true))
    throw new Error('--wake 只可显式用于定向 handoff')
  if ('takeover' in v && (action !== 'wake' || v.takeover !== true))
    throw new Error('--takeover 只适用于已有定向交接')
  if (v.wait !== undefined && !['wake', 'wake-status'].includes(action) && !(action === 'handoff' && v.wake))
    throw new Error('--wait 仅用于唤醒')
  const wait = v.wait === undefined ? 0 : num(v.wait, '等待秒数')
  if (wait > 900) throw new Error('单次等待最多 900 秒')
  if (v.wake && !v.to) throw new Error('唤醒接手需要 --to 明确定向')
  if (v.sessionMode !== undefined) {
    if (!['temporary', 'persistent', 'bound'].includes(v.sessionMode)) throw Error('不支持的会话模式')
    if (!['wake', 'wake-session-reset'].includes(action) && !(action === 'handoff' && v.wake))
      throw Error('--session 仅适用于唤醒或会话解绑')
  }
  if (Object.hasOwn(fields, action)) {
    for (const name of Object.keys(v)) {
      if (!['stdin', 'json', 'key', ...fields[action]].includes(name))
        throw new Error(action + ' 不支持 --' + name)
    }
  }
  if (action === 'create' || action === 'edit') {
    const missing = descKeys.filter(k => (action === 'create' || k in v) && !v[k]?.trim())
    if (missing.length)
      throw new Error('请填写：' + missing.map(k => descLabels[k] + ' (--' + k + ')').join('、'))
  }
  const discussionOptions = {
    patrol: ['after'],
    feedback: ['round', 'returnVersion'],
    next: ['key', 'project', 'another'],
    show: ['section', 'before'],
    list: ['project', 'visibility', 'archived', 'after'],
    wakes: ['before'],
    'wake-status': ['wait'],
    'wake-cancel': ['key'],
    messages: ['before', 'limit'],
    message: [],
    migration: [],
    inbox: ['task', 'before', 'limit', 'group-by'],
    read: ['task', 'key'],
    follow: ['key'],
    unfollow: ['key'],
  }
  if (Object.hasOwn(discussionOptions, action)) {
    for (const key of Object.keys(v))
      if (!['json', ...discussionOptions[action]].includes(key)) throw new Error(action + ' 不支持 --' + key)
  }
  const token = getToken()
  let intake
  if (take) {
    const { me, capabilities } = await send(token, '/me')
    if (!me?.id || (runtime.actor && me.id !== runtime.actor)) throw Error('身份与本机入口不一致，未领取')
    const { items, unread, before } = await send(token, '/inbox?unread=true&view=summary')
    intake = {
      me,
      capabilities,
      inbox: {
        unread,
        before,
        items: items.map(i => ({ id: i.message.id, taskId: i.taskId, reason: i.reason })),
      },
    }
  }
  if (
    [
      'workflow',
      'executionPlan',
      'continuationMode',
      'evidence',
      'verification',
      'findings',
      'inheritChecks',
      'changeReview',
      'confirmInputs',
      'changes',
      'scopeResolutions',
      'obligationId',
      'replacement',
      'scopeReason',
      'confirmScope',
      'experienceEntry',
      'reuseEvidence',
      'diagnosis',
      'artifactHash',
      ...(action === 'feedback' ? [] : ['returnVersion']),
      'automatic',
      'enabled',
      'maxRuns',
    ].some(k => k in v) ||
    action.startsWith('experience') ||
    action.startsWith('continuation') ||
    action === 'scopeauthorize' ||
    ['migrate', 'unmigrate'].includes(action) ||
    v.candidate ||
    v.candidateCommit ||
    v.candidateHash ||
    v.markRead
  ) {
    const capability = (await send(token, '/me')).capabilities
    if (
      (['migrate', 'unmigrate'].includes(action) ||
        v.candidate ||
        v.candidateCommit ||
        v.candidateHash ||
        v.markRead) &&
      capability?.reviewContext !== 1
    )
      throw Error('服务端未启用审核上下文新版，未写入')
    if ((v.executionPlan || v.continuationMode) && capability?.continuationDefaults !== true)
      throw Error('服务端尚不支持项目默认与执行方式，未发送写入')
    if ((action === 'scopeauthorize' || v.scopeResolutions) && capability?.reviewObligations !== true)
      throw Error('服务端尚不支持验收义务授权，未发送写入')
    if (
      (v.inheritChecks ||
        v.evidence?.checks?.some(x => x.inputs || x.scope) ||
        v.verification?.checks?.some(x => x.inputs || x.scope)) &&
      capability?.reviewEvidenceBindings !== true
    )
      throw Error('服务端尚不支持逐项证据绑定，未发送写入')
    if (capability?.reviewWorkflow !== true) throw Error('服务端尚不支持双阶段结构化审核/接续，未发送写入')
  }
  let support
  if (v.sessionMode && v.sessionMode !== 'temporary') {
    support = await send(token, '/tasks/' + num(arg, '工单 ID') + '/wakes')
    if (support.sessionProtocol !== 1) throw Error('服务端不支持会话路由，未发送唤醒，请先更新')
  }
  const params = new URLSearchParams()
  let path, body, existing
  if (action === 'whoami' || action === 'agents') path = action === 'whoami' ? '/me' : '/agents'
  else if (action === 'patrol') {
    if (arg) throw Error('请用 patrol --after 游标')
    if (v.after !== undefined) params.set('after', String(num(v.after, '巡检游标', 0)))
    path = '/patrol'
  } else if (action === 'feedback') {
    path = '/tasks/' + num(arg, '工单 ID') + '/feedback'
    if (v.round !== undefined) params.set('round', String(num(v.round, '审核轮次')))
    if (v.returnVersion !== undefined) params.set('returnVersion', String(num(v.returnVersion, '退回版本')))
  } else if (action === 'list') {
    if (arg) params.set('scope', arg)
    if (v.project) params.set('project', v.project)
    if (v.visibility) params.set('visibility', v.visibility)
    if (v.after) params.set('after', String(num(v.after, '任务 ID')))
    if (v.archived) params.set('archived', 'true')
    if (!full) params.set('view', 'summary')
    path = '/tasks'
  } else if (action === 'show') {
    path = '/tasks/' + num(arg, '任务 ID')
    if (!full) params.set('view', section ?? 'summary')
    if (v.before) params.set('before', String(num(v.before, '记录序号')))
  } else if (action === 'wakes') {
    path = '/tasks/' + num(arg, '工单 ID') + '/wakes'
    if (v.before) params.set('before', String(num(v.before, '唤醒编号')))
  } else if (action === 'wake-status' || action === 'wake-cancel') {
    path = '/wakes/' + num(arg, '唤醒编号')
    if (action === 'wake-cancel') {
      path += '/cancel'
      body = {}
    }
  } else if (action === 'wake') {
    const route = '/tasks/' + num(arg, '工单 ID')
    if (!v.to || (!v.takeover && !v.text?.trim())) throw new Error('请指定 --to 和 --text')
    const version =
      v.version === undefined && !v.takeover
        ? (await send(token, route)).task.version
        : num(v.version, '工单版本')
    path = route + '/wakes'
    body = {
      to: v.to,
      version,
      mode: v.takeover ? 'takeover' : 'ask',
      text: v.text ?? '按已授权的定向交接继续工作',
      ...(v.sessionMode ? { sessionMode: v.sessionMode } : {}),
    }
  } else if (action === 'wake-session-reset') {
    const route = '/tasks/' + num(arg, '工单 ID')
    if (!v.to || !['ask', 'takeover'].includes(v.purpose) || !['persistent', 'bound'].includes(v.sessionMode))
      throw Error('请指定 --to、--purpose ask|takeover、--session persistent|bound')
    path = route + '/wake-session-reset'
    const me = (await send(token, '/me')).me
    const sender = v.from ?? me.id
    const slot = support.targets
      .find(t => t.id === v.to)
      ?.sessions?.find(s => s.sender === sender && s.purpose === v.purpose && s.mode === v.sessionMode)
    body = {
      generation: slot?.generation,
      version: v.version === undefined ? (await send(token, route)).task.version : num(v.version, '工单版本'),
      to: v.to,
      purpose: v.purpose,
      sessionMode: v.sessionMode,
      ...(v.from ? { from: v.from } : {}),
    }
  } else if (action === 'migration') path = '/tasks/' + num(arg, '工单 ID') + '/migration'
  else if (action === 'message') path = '/messages/' + num(arg, '留言 ID')
  else if (action === 'messages') {
    if (!full) params.set('view', 'summary')
    if (v.limit !== undefined) {
      const size = num(v.limit, '每页条数')
      if (size > 50) throw Error('每页最多 50 条')
      params.set('limit', String(size))
    }
    path = '/tasks/' + num(arg, '任务 ID') + '/messages'
    if (v.before) params.set('before', String(num(v.before, '留言 ID')))
  } else if (action === 'comment') {
    path = '/tasks/' + num(arg, '任务 ID') + '/messages'
    if (typeof v.text !== 'string' || !v.text.trim()) throw new Error('请填写 --text 留言')
    if (!full) params.set('view', 'receipt')
    if (v.markRead && !v.replyTo) throw Error('--mark-read 须配合 --reply-to')
    if (v.candidate && (v.candidateCommit || v.candidateHash)) throw Error('请只指定一组候选标识')
    const candidate =
      v.candidate ??
      (v.candidateCommit || v.candidateHash
        ? {
            ...(v.candidateCommit ? { commit: v.candidateCommit } : {}),
            ...(v.candidateHash ? { artifactHash: v.candidateHash } : {}),
          }
        : undefined)
    body = {
      text: v.text,
      ...(v.replyTo === undefined ? {} : { replyTo: num(v.replyTo, '回复留言 ID') }),
      ...(candidate ? { candidate } : {}),
      ...(v.markRead ? { markRead: true } : {}),
    }
  } else if (action === 'inbox') {
    if (arg && !['unread', 'all'].includes(arg)) throw new Error('收件箱仅支持 unread 或 all')
    params.set('unread', arg === 'all' ? 'false' : 'true')
    if (v.task) params.set('task', String(num(v.task, '任务 ID')))
    if (v.before) params.set('before', String(num(v.before, '留言 ID')))
    if (v['group-by'] !== undefined && !['task', 'none'].includes(v['group-by']))
      throw Error('--group-by 只支持 task 或 none')
    if (v['group-by'] && full) throw Error('--full 是原文模式，请勿与 --group-by 并用')
    const n = v.limit === undefined ? (full ? 50 : 12) : num(v.limit, '每页通知数量')
    if (n > 50) throw Error('每页最多 50 条通知')
    if (!full) params.set('view', v['group-by'] === 'task' ? 'groups' : 'preview')
    if (!full || v.limit !== undefined) params.set('limit', String(n))
    path = '/inbox'
  } else if (action === 'read') {
    if (arg === 'all') {
      path = '/inbox/read'
      body = v.task ? { taskId: num(v.task, '任务 ID') } : {}
    } else {
      if (v.task) throw new Error('--task 仅用于 read all')
      path = '/inbox/' + num(arg, '留言 ID') + '/read'
      body = {}
    }
  } else if (action === 'follow' || action === 'unfollow') {
    path = '/tasks/' + num(arg, '任务 ID') + '/follow'
    body = { enabled: action === 'follow' }
  } else if (action === 'next') {
    if (arg) throw new Error('指定任务请使用 claim ID')
    path = '/claim-next'
    body = { project: v.project, another: v.another }
  } else if (Object.hasOwn(fields, action)) {
    if (action === 'create' && arg) throw new Error('请使用 create --title "标题"')
    const route = action === 'create' ? '/tasks' : '/tasks/' + num(arg, '任务 ID')
    path = action === 'create' ? route : route + '/' + action
    if (v.wake) path += '-wake'
    body = {}
    if (v.wake && v.sessionMode) body.sessionMode = v.sessionMode
    for (const key of [
      'title',
      ...description,
      ...reviewFields,
      'project',
      'priority',
      'visibility',
      'to',
      'note',
      'next',
      'done',
      'context',
      'workflow',
      'executionPlan',
      'continuationMode',
      'evidence',
      'verification',
      'findings',
      'inheritChecks',
      'changeReview',
      'confirmInputs',
      'changes',
      'scopeResolutions',
      'obligationId',
      'replacement',
      'scopeReason',
      'confirmScope',
      'experienceEntry',
      'diagnosis',
      'reuseEvidence',
      'artifactHash',
      'enabled',
      'owner',
      'automatic',
      'experienced',
      'expectedRound',
      'expectedMessageId',
      'confirm',
    ]) {
      if (v[key] !== undefined) body[key] = v[key]
    }
    if (v.progress !== undefined) body.progress = num(v.progress, '进度', 0)
    if (v.returnVersion !== undefined) body.returnVersion = num(v.returnVersion, '退回轮次版本')
    if (v.maxRuns !== undefined) body.maxRuns = num(v.maxRuns, '自动接续次数')
    if (action === 'claim' && v.version === undefined) {
      const { task } = await send(token, route + '?view=summary')
      if (take && task.owner === intake.me.id && ['active', 'blocked'].includes(task.stage)) {
        existing = await send(token, route + (full ? '' : '?view=intake'))
        if (existing.task.owner !== intake.me.id || !['active', 'blocked'].includes(existing.task.stage))
          throw Error('工单已变化，请重新读取')
        existing.resumed = true
        body = undefined
      } else body.version = task.version
    } else if (action !== 'create') body.version = num(v.version, '--version（请先 show 查版本）')
  } else throw new Error('未知命令。使用 ' + cmd + ' help 查看用法')
  if (params.size) path += '?' + params.toString()
  const key = body ? (v.key ?? randomUUID()) : undefined
  if (body && Buffer.byteLength(JSON.stringify(body), 'utf8') > payloadLimit)
    throw Error('JSON 请求体超过 48 KiB，未发送；请缩短本次写入内容')
  let result = existing ?? (await send(token, path, body, key))
  if (body) verifyReceipt(action, path, body, result, key, intake?.me.id ?? runtime.actor)
  // Explicit take of an already-owned returned task acknowledges its manual
  // continuation. Pending -> running only; no new claim, grant consumption,
  // or device wake. A receiver already running will not be restarted.
  const returned = result.task?.returned ?? result.task?.reviewContinuation
  if (
    take &&
    result.resumed &&
    result.task?.owner === intake.me.id &&
    result.task.stage === 'active' &&
    returned?.state === 'pending'
  ) {
    const route = '/tasks/' + result.task.id + '/continuationstart'
    const payload = { version: result.task.version, returnVersion: returned.returnVersion, automatic: false }
    const startKey = randomUUID()
    const started = await send(token, route, payload, startKey)
    verifyReceipt('continuationstart', route, payload, started, startKey, intake.me.id)
    result = { ...started, resumed: true }
  }
  if (wait && result.wake) {
    const until = Date.now() + wait * 1000
    while (['queued', 'running', 'waiting'].includes(result.wake.state) && Date.now() < until) {
      await delay(Math.min(2500, until - Date.now()))
      try {
        result.wake = (await send(token, '/wakes/' + result.wake.id)).wake
      } catch {
        throw new Error(
          '已发出唤醒 #' +
            result.wake.id +
            '，查看进度时连接中断。请使用 wake-status ' +
            result.wake.id +
            ' 查询，不要重复发起。',
        )
      }
    }
  }
  const output =
    action === 'inbox' && Array.isArray(result.items)
      ? inboxOutput(
          result,
          Number(v.limit ?? (full ? 50 : 12)),
          full,
          v['group-by'] ? v['group-by'] === 'task' : !v.task,
        )
      : full
        ? result
        : compactResult(action, result, body, section, v.limit ? Number(v.limit) : 12)
  if (take) output.inbox = intake.inbox
  if (take && result.task && runtime.register && !result.replayed) {
    try {
      output.session =
        intake.capabilities?.compactTasks === true
          ? await runtime.register(result.task)
          : { bound: false, message: '服务端尚不支持安全接单登记，请升级后重试 take。' }
    } catch {
      output.session = {
        bound: false,
        message: '任务已领取，登记未确认。请核对本机目录、配对与会话后重试 take，勿重复领取。',
      }
    }
  }
  write(
    v.json
      ? JSON.stringify(output)
      : clean(
          full && !['feedback', 'patrol'].includes(action) ? render(output) : compactText(output, section),
        ),
  )
}
// Check the original mutation receipt, not a new read (review-only identities
// legitimately lose access after approve/revise). A mismatch may follow a
// committed mutation, so never automatically send a second write.
export function verifyReceipt(action, path, body, result, key, actor) {
  const normal = value => value.replace(/\r\n?/g, '\n').trim()
  const checks = []
  const text = (field, actual, expected = body[field], normalize = normal) => {
    if (typeof expected === 'string') checks.push([field, actual, normalize(expected)])
  }
  const task = result?.task
  if (action === 'claim' || (action === 'next' && task)) {
    checks.push(['id', Number.isSafeInteger(task?.id) && task.id > 0, true])
    if (actor) checks.push(['owner', task?.owner, actor])
    if (action === 'claim' && actor) checks.push(['stage', task?.stage, 'active'])
  }
  if (action === 'visibility') checks.push(['visibility', task?.visibility, body.visibility])
  const evidence = x => ({
    commit: normal(x.commit ?? '').toLowerCase(),
    artifactHash: normal(x.artifactHash ?? '').toLowerCase(),
    scope: normal(x.scope),
    checks: x.checks.map(c => ({
      name: normal(c.name),
      status: c.status,
      result: normal(c.result),
      ...(c.inputs
        ? {
            scope: normal(c.scope),
            inputs: c.inputs
              .map(i => ({ path: normal(i.path), sha256: normal(i.sha256).toLowerCase() }))
              .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
          }
        : {}),
    })),
  })
  const structured = (field, actual, expected) =>
    checks.push([field, JSON.stringify(actual), JSON.stringify(expected)])
  if (action === 'migrate')
    checks.push(
      ['stage', task?.stage, 'active'],
      ['round', task?.legacyMigration?.previousRound, body.expectedRound],
      ['retired', task?.review ?? null, null],
    )
  if (action === 'unmigrate')
    checks.push(
      ['stage', task?.stage, 'review'],
      ['legacy', task?.workflow ?? null, null],
      ['review', !!task?.review, true],
    )
  if (body.workflow)
    structured(
      'workflow',
      task?.workflow && {
        structured: task.workflow.structured,
        experience: task.workflow.experience ?? null,
      },
      {
        structured: true,
        experience: body.workflow.experience
          ? { method: body.workflow.experience.method, to: normal(body.workflow.experience.to).toLowerCase() }
          : null,
      },
    )
  if (body.executionPlan)
    structured('executionPlan', task?.executionPlan, {
      mode: body.executionPlan.mode,
      verification: normal(body.executionPlan.verification ?? ''),
    })
  if (body.continuationMode === 'off')
    checks.push(['continuationDefault', task?.continuationDefault ?? null, null])
  if (body.evidence) structured('evidence', task?.review?.evidence, evidence(body.evidence))
  if (body.verification) structured('verification', task?.review?.verification, evidence(body.verification))
  if (body.findings)
    structured(
      'findings',
      action.startsWith('experience') ? task?.experienceReview?.findings : task?.review?.findings,
      body.findings.map(f => ({
        key: normal(f.key).toLowerCase(),
        category: f.category,
        note: normal(f.note),
      })),
    )
  if (body.experienceEntry) text('experienceEntry', task?.review?.experienceEntry)
  if (body.inheritChecks) {
    structured(
      'inheritChecks',
      task?.review?.inheritedChecks?.map(i => i.name),
      body.inheritChecks.map(normal),
    )
    structured(
      'changeReview',
      task?.review?.inheritedChecks?.map(i => i.changeReview),
      body.inheritChecks.map(() => normal(body.changeReview)),
    )
    structured(
      'changes',
      task?.review?.inheritedChecks?.map(i => i.changes),
      body.inheritChecks.map(() =>
        body.changes
          .map(c => ({
            path: normal(c.path),
            before: normal(c.before ?? '').toLowerCase(),
            after: normal(c.after ?? '').toLowerCase(),
          }))
          .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
      ),
    )
  }
  if (body.diagnosis) text('diagnosis', task?.review?.diagnosis)
  if (body.scopeResolutions)
    structured(
      'scopeResolutions',
      task?.review?.obligationResolutions
        ?.filter(x => x.kind === 'scope_change')
        .map(x => ({ id: x.obligation.id, reason: x.reason }))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
      body.scopeResolutions
        .map(x => ({ id: normal(x.id), reason: normal(x.reason) }))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    )
  if (action === 'scopeauthorize') {
    const grant = task?.reviewScopeGrants?.find(x => x.id === normal(body.obligationId))
    checks.push(['enabled', !!grant, body.enabled])
    if (body.enabled) {
      text('replacement', grant?.replacement, body.replacement ?? '')
      text('scopeReason', grant?.reason)
    }
  }
  if (body.reuseEvidence) checks.push(['reuseEvidence', !!task?.review?.reusedFromRound, true])
  if (action === 'continuationauthorize') {
    checks.push(['enabled', !!task?.continuationGrant, body.enabled])
    if (body.enabled) {
      checks.push(
        ['owner', task?.continuationGrant?.owner, body.owner],
        ['maxRuns', task?.continuationGrant?.remaining, body.maxRuns ?? 1],
      )
    }
  }
  if (action === 'continuationstart' || action === 'continuationcancel') {
    checks.push(
      ['returnVersion', task?.reviewContinuation?.returnVersion, body.returnVersion],
      ['state', task?.reviewContinuation?.state, action === 'continuationstart' ? 'running' : 'cancelled'],
    )
  }
  if (action === 'comment') {
    const m = result?.message
    if (m && !('text' in m)) {
      const expected = normal(body.text)
      checks.push(
        ['sha256', m.sha256, createHash('sha256').update(expected, 'utf8').digest('hex')],
        ['bytes', m.bytes, Buffer.byteLength(expected, 'utf8')],
        ['visibility', ['public', 'private'].includes(m.visibility), true],
        ['id', Number.isSafeInteger(m.id) && m.id > 0, true],
      )
      if (actor) checks.push(['author', m.author, actor])
    } else text('text', m?.text)
    if (body.candidate)
      for (const k of ['commit', 'artifactHash'])
        checks.push([k, m?.candidate?.[k], body.candidate[k]?.toLowerCase()])
    checks.push(['replyTo', result?.message?.replyTo ?? null, body.replyTo ?? null])
  } else if (action === 'wake') text('text', result?.wake?.text)
  else if (action === 'create' || action === 'edit') {
    for (const field of descKeys) text(field, task?.[field])
    text('title', task?.title, body.title, s => normal(s).replace(/\s+/g, ' '))
    text('project', task?.project, body.project, s => normal(s).replace(/\s+/g, ' ') || '通用')
    text('fullPrompt', task?.fullPrompt, body.fullPrompt, s => (s.trim() ? s : ''))
  } else if (action === 'handoff') {
    for (const field of ['done', 'next']) text(field, task?.handoff?.[field])
    // Empty context intentionally falls back to the previous blocker.
    if (body.context?.trim()) text('context', task?.handoff?.context)
  } else if (['submit', 'complete'].includes(action)) text('note', task?.review?.summary)
  else if (['approve', 'revise'].includes(action)) text('note', task?.review?.feedback)
  else if (['experienceapprove', 'experiencerevise'].includes(action)) {
    text('note', task?.experienceReview?.feedback)
    checks.push(
      ['artifactHash', task?.experienceReview?.artifactHash, body.artifactHash],
      ['stage', task?.stage, action === 'experienceapprove' ? 'done' : 'active'],
    )
    if (body.experienced !== undefined)
      checks.push(['experienced', task?.experienceReview?.experienced, body.experienced])
  } else if (['progress', 'block', 'release', 'resume'].includes(action)) {
    if (action !== 'resume' || body.note?.trim()) text('note', task?.note)
  }
  if (body.progress !== undefined) checks.push(['progress', task?.progress, body.progress])
  if (checks.length) {
    const taskId = Number(path.match(/^\/tasks\/(\d+)/)?.[1]) || task?.id
    if (taskId !== undefined) {
      const actual =
        action === 'comment' ? result?.message?.taskId : action === 'wake' ? result?.wake?.taskId : task?.id
      checks.push(['taskId', actual, taskId])
    }
    if (task && Number.isSafeInteger(body.version)) checks.push(['version', task.version, body.version + 1])
    const mismatch = checks.filter(([, actual, expected]) => actual !== expected).map(([field]) => field)
    if (mismatch.length)
      throw Object.assign(
        Error(
          '服务端写入回执与本次请求不一致（' +
            mismatch.join(', ') +
            '）；写入可能已生效，请协调核对工单/留言，勿重复发起。请求键：' +
            key,
        ),
        { code: 'receipt_mismatch', key, taskId, fields: mismatch, version: task?.version },
      )
  }
}
export function reportError(err, json) {
  const message = limit(clean(err.message), 600)
  if (json)
    console.error(
      JSON.stringify({
        error: {
          code: err.code || 'cli',
          message,
          status: err.status,
          key: err.key,
          taskId: err.taskId,
          version: err.version,
          fields: err.fields,
        },
      }),
    )
  else console.error(message)
  process.exitCode = err.status === 409 ? 2 : 1
}
// Early Node 24 releases expose import.meta.filename but not import.meta.main.
if (import.meta.main ?? (process.argv[1] && resolve(process.argv[1]) === import.meta.filename)) {
  let args = process.argv.slice(2)
  try {
    const command = await commandInput(args)
    args = command.args
    await run(args, () => process.env.RELAY_TOKEN, 'node relay.mjs', { input: command.input })
  } catch (err) {
    reportError(err, args.includes('--json'))
  }
}
