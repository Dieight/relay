// Local-only, synthetic board backed by the real Worker and built UI.
// No production keys, model launches, or production task mutations.
import { fixture } from '../test/wake-fixture.mjs'
import { readFile } from 'node:fs/promises'
import { resolve, relative, isAbsolute, extname } from 'node:path'
const dist = resolve('dist')
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.md': 'text/plain; charset=utf-8',
}
export const exampleEvidence = {
  commit: 'a'.repeat(40),
  artifactHash: 'b'.repeat(64),
  scope: '页面结构、移动端布局与交互按钮',
  checks: [
    { name: '构建', status: 'passed', result: '本地模拟产物构建成功（演示证据）' },
    { name: '移动端测试', status: 'passed', result: '390px 布局与按钮回归（演示证据）' },
  ],
}
const exampleVerification = {
  ...exampleEvidence,
  scope: '独立核对相同提交、产物与交互',
  checks: [{ name: '独立技术复核', status: 'passed', result: '此为预览演示数据，不是生产项目审核' }],
}
export async function localBoard(port = 0) {
  let f
  f = await fixture(
    async req => {
      const url = new URL(req.url)
      if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost')
        return new Response(null, { status: 404 })
      const role = url.pathname.match(/^\/preview\/(admin|codex|agy|dot-review)$/)
      if (role) {
        const { ticket } = await f.call(role[1], '/tickets', {})
        return Response.redirect(url.origin + '/#ticket=' + ticket)
      }
      if (url.pathname === '/preview/artifact')
        return new Response(
          `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>本地体验样例</title><style>body{font:16px system-ui;background:#f5f4ef;color:#141619;margin:0;padding:32px}main{max-width:680px;margin:auto;padding:24px;border:1px solid #dcd9ce;background:white}h1{font-size:32px}summary{padding:14px;background:#141619;color:white;cursor:pointer}small{color:#575b62}</style></head><body><main><small>Relay · 仅本地演示</small><h1>体验样例</h1><p>这里代表你真实项目的候选网页。可再回到 Relay 体验审核卡片，通过或退回具体改进。</p><details><summary>试一下交互</summary><p>已展开 · 示例反馈</p></details><p><small>没有生产内容、账号或真实模型调用。</small></p></main></body></html>`,
          { headers: { 'Content-Type': 'text/html; charset=utf-8' } },
        )
      const candidate = resolve(dist, '.' + (url.pathname === '/' ? '/index.html' : url.pathname)),
        name = relative(dist, candidate)
      if (!name || isAbsolute(name) || name.startsWith('..')) return new Response(null, { status: 404 })
      try {
        const asset = await readFile(candidate)
        const bytes =
          name === 'index.html'
            ? asset.toString('utf8').replace('Relay · Agent 任务面板', 'Relay · 本地隔离演示（非生产）')
            : asset
        return new Response(bytes, {
          headers: { 'Content-Type': types[extname(candidate)] ?? 'application/octet-stream' },
        })
      } catch {
        return new Response(null, { status: 404 })
      }
    },
    { port },
  )
  const home = await f.mf.ready
  return { ...f, home }
}
export async function reviewPreview(port = 0) {
  const f = await localBoard(port)
  const { home } = f
  const experienceEntry = new URL('/preview/artifact', home).href
  const workflow = { structured: true, experience: { method: 'preview', to: 'admin' } }
  async function change(actor, t, action, body = {}) {
    return (await f.call(actor, '/tasks/' + t.id + '/' + action, { version: t.version, ...body })).task
  }
  async function make(title, extra = {}) {
    return f.active('codex', {
      title,
      project: '本地隔离演示 · 非生产',
      goal: '在候选版本中完成指定功能并提供真实可体验入口。',
      constraints: '本地演示数据；不连接生产系统。',
      acceptance: '代码与实际体验分别确认，必要时退回具体问题。',
      workflow,
      ...extra,
    })
  }
  const submit = (t, extra = {}) =>
    change('codex', t, 'submit', {
      note: '已交付候选预览，技术审查先行。此工单仅用于本地体验。',
      evidence: exampleEvidence,
      experienceEntry,
      ...extra,
    })
  const approve = t =>
    change('dot-review', t, 'approve', {
      note: '演示：独立技术复核通过。',
      verification: exampleVerification,
      findings: [],
    })
  const revise = t =>
    change('dot-review', t, 'revise', {
      note: '窄屏按钮边缘出现溢出，请再次复现并修复。',
      verification: {
        ...exampleVerification,
        checks: [{ name: '窄屏回归', status: 'failed', result: '模拟阻断' }],
      },
      findings: [{ key: 'mobile-overflow', category: 'product_blocker', note: '390px 时按钮不应横向溢出' }],
    })
  const one = await approve(await submit(await make('网页设计 · 等待你的体验审核')))
  const two = await submit(await make('功能修复 · 等待技术审核'))
  let three = await revise(await submit(await make('重复退回 · 先专项诊断再接续')))
  three = await revise(await submit(three))
  let four = await make('MOD / 客户端 · 等待实机体验', {
    workflow: { structured: true, experience: { method: 'hands_on', to: 'admin' } },
  })
  four = await approve(
    await submit(four, {
      experienceEntry:
        '在自己的测试实例中打开候选产物，验证交互、稳定性与主观感受。此处仅为流程示例，不包含真实 MOD。',
    }),
  )
  const five = await revise(await submit(await make('测试阻断示例 · 待原执行者接续')))
  let legacy = await f.active('agy', {
    title: '历史任务 · 单阶段审核',
    project: '本地隔离演示 · 非生产',
    goal: '旧工单正常完成',
    constraints: '保留历史数据',
    acceptance: '不要求体验审核',
  })
  legacy = await change('agy', legacy, 'submit', { note: '旧版普通交付' })
  legacy = await change('dot-review', legacy, 'approve', { note: '旧版独立审核完成' })
  // Isolated selective review example: only test label input changes, no product change.
  const check = (name, status, hash) => ({
    name,
    status,
    result: '合成示例：' + status,
    scope: name + ' 检查及其输入',
    inputs: [
      { path: name + '.test.mjs', sha256: hash.repeat(64) },
      { path: 'product.html', sha256: 'b'.repeat(64) },
    ],
  })
  const before = {
    ...exampleEvidence,
    scope: '三个独立检查项的隔离样例',
    checks: [
      check('layout', 'passed', 'c'),
      check('label', 'failed', 'd'),
      check('accessibility', 'failed', '1'),
    ],
  }
  const middle = {
    ...before,
    commit: 'e'.repeat(40),
    checks: [before.checks[0], check('label', 'passed', 'f'), before.checks[2]],
  }
  const after = {
    ...middle,
    commit: 'f'.repeat(40),
    checks: [middle.checks[0], middle.checks[1], check('accessibility', 'passed', '2')],
  }
  const testFind = name => ({ key: name + '-test', category: 'test_blocker', note: '模拟测试断言失败' })
  let selective = await make('逐项证据复用 · 第三轮', { workflow: { structured: true } })
  selective = await change('codex', selective, 'submit', { note: '第一轮检查的演示数据', evidence: before })
  selective = await change('dot-review', selective, 'revise', {
    note: 'label 与 accessibility 需修复（演示）',
    verification: before,
    findings: [testFind('label'), testFind('accessibility')],
  })
  selective = await change('codex', selective, 'submit', {
    note: '仅修 label 测试（演示）',
    evidence: middle,
  })
  selective = await change('dot-review', selective, 'revise', {
    note: 'layout 继承，accessibility 尚未通过（演示）',
    verification: { ...middle, checks: middle.checks.slice(1) },
    findings: [testFind('accessibility')],
    inheritChecks: ['layout'],
    confirmInputs: true,
    changeReview: '演示核验 label 实际变更与 layout 输入',
    changes: [{ path: 'label.test.mjs', before: 'd'.repeat(64), after: 'f'.repeat(64) }],
  })
  selective = await change('codex', selective, 'submit', {
    note: '仅修 accessibility 测试（演示）',
    evidence: after,
    diagnosis: '重复失败根因示例：旧测试期望值，修正后复测',
  })
  let scopeCase = await make('未解决检查 · 授权范围调整', { workflow: { structured: true } })
  const scopeBefore = {
    ...exampleEvidence,
    scope: '独立演示旧验收范围',
    checks: [check('layout', 'passed', 'c'), check('obsolete-test', 'not_run', 'd')],
  }
  scopeCase = await change('codex', scopeCase, 'submit', { note: '合成旧检查未运行', evidence: scopeBefore })
  scopeCase = await change('dot-review', scopeCase, 'revise', {
    note: '旧检查未运行，仍待确认',
    verification: scopeBefore,
    findings: [testFind('obsolete')],
  })
  const scopeAfter = { ...scopeBefore, commit: 'e'.repeat(40), checks: [scopeBefore.checks[0]] }
  await f.call('admin', '/continuation-defaults', {
    project: '可信演示项目',
    owner: 'agy',
    enabled: true,
    revision: 0,
    maxRuns: 3,
  })
  const trustedFields = {
    goal: '示例：在已明确项目中修改文件',
    constraints: '仅隔离演示项目；真实项目和模型不参与',
    acceptance: '由独立审核员复核并记录实际证据',
    project: '可信演示项目',
    to: 'agy',
    visibility: 'private',
    reviewMode: 'independent',
    reviewer: 'dot-review',
    workflow: { structured: true },
  }
  const trusted = (
    await f.call('admin', '/tasks', { ...trustedFields, title: '项目默认 · 领取后继承自动继续' })
  ).task
  const interactive = (
    await f.call('admin', '/tasks', {
      ...trustedFields,
      title: '交互验证 · 构建与测试计划示例',
      executionPlan: {
        mode: 'interactive',
        verification: '原交互会话核对合成构建计划、测试记录和产物；此示例不实际执行。',
      },
    })
  ).task
  return {
    ...f,
    home,
    experienceEntry,
    scopeAfter,
    tasks: {
      experience: one,
      technical: two,
      diagnostic: three,
      handsOn: four,
      queued: five,
      legacy,
      selective,
      scopeCase,
      trusted,
      interactive,
    },
  }
}
