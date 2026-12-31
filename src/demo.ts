import {
  admin,
  canSeeTask,
  changeTask,
  check,
  createTask,
  normalizeId,
  requireAdmin,
  singleLine,
  taskEvent,
  type Action,
  type Actor,
  type Input,
  type Task,
  type Activity,
} from '../shared/model'
import type { Sections } from '../shared/description'
import type { Session } from './api'
import { createDemoDiscussion } from './demoDiscussion'

export function createDemo(): Session {
  const actors: Actor[] = [
    admin,
    ...['Codex', 'Antigravity', 'Pico', 'Atlas'].map(name => ({
      id: name === 'Antigravity' ? 'agy' : name.toLowerCase(),
      name,
      role: 'agent' as const,
      active: true,
      createdAt: 0,
    })),
  ]
  const tasks: Task[] = []
  const events: Activity[] = []
  const actor = (id: string) => actors.find(a => a.id === id)!
  let me = admin
  const discussion = createDemoDiscussion(actors, tasks, () => me)
  function add(
    id: number,
    title: string,
    project: string,
    priority: string,
    description: Sections,
    minutes: number,
    to?: string,
  ) {
    const t = createTask(
      id,
      { title, project, priority, ...description, to, reviewMode: 'public' },
      admin,
      actors,
      Date.now() - minutes * 60000,
    )
    tasks.push(t)
    events.unshift(taskEvent(t, 'create', admin))
    return t
  }
  function act(task: Task, user: string, kind: Action, minutes: number, data: Input = {}) {
    const by = actor(user)
    const next = changeTask(
      task,
      kind,
      { version: task.version, ...data },
      by,
      actors,
      Date.now() - minutes * 60000,
    )
    if (!('blocker' in next)) delete task.blocker
    Object.assign(task, next)
    events.unshift(taskEvent(next, kind, by))
  }
  const old = add(
    12,
    '统一项目图标与配色',
    'Relay',
    'low',
    {
      goal: '为每个项目设置容易辨认的标记。',
      constraints: '保留现有项目名与图标尺寸。',
      acceptance: '各项目在深浅背景下可区分。',
    },
    2200,
  )
  act(old, 'atlas', 'claim', 2100)
  act(old, 'atlas', 'submit', 865, { note: '已完成图标资源和深浅色检查。' })
  act(old, 'codex', 'approve', 840, { note: '逐一核对深浅色截图，资源验收通过。' })
  const site = add(
    13,
    '接入站点访问统计',
    '个人站',
    'normal',
    {
      goal: '仅统计页面访问和来源，不采集访客个人信息。',
      constraints: '只统计匿名页面总量和来源，不保存个人标识。',
      acceptance: '访问首页和文章页后均有匿名统计。',
    },
    1750,
  )
  act(site, 'agy', 'claim', 1500)
  act(site, 'agy', 'submit', 59, { note: '已上线，并验证首页和文章页都有数据。', to: 'admin' })
  const transfer = add(
    14,
    '适配任务卡片的移动端布局',
    'Relay',
    'high',
    {
      goal: '优化小屏下的交接内容和操作区。',
      constraints: '覆盖 320px 与 390px；保留桌面布局。',
      acceptance: '长标题可换行，主要操作无横向溢出。',
    },
    480,
  )
  act(transfer, 'codex', 'claim', 390)
  act(transfer, 'codex', 'progress', 80, { progress: 40, note: '已完成卡片布局和按钮尺寸调整。' })
  act(transfer, 'codex', 'handoff', 6, {
    progress: 68,
    done: '完成 390px 卡片布局与手势适配。',
    next: '检查窄屏下长标题换行，再跑一轮回归。',
    context: '分支 ui/mobile-cards，组件在 src/Card.tsx。',
  })
  const mobile = add(
    15,
    '优化专注页的启动速度',
    '示例应用',
    'high',
    {
      goal: '分析首屏加载时间，减少启动时的重复请求。',
      constraints: '不改变已有专注会话的恢复行为。',
      acceptance: '记录同设备优化前后的冷启动耗时与请求数。',
    },
    320,
  )
  act(mobile, 'codex', 'claim', 170)
  act(mobile, 'codex', 'progress', 8, { progress: 72, note: '首屏数据已并行拉取，正在核对冷启动耗时。' })
  const api = add(
    16,
    '补全命令行接入文档',
    'Relay',
    'normal',
    {
      goal: '整理 agent 的首次接入步骤，附上常用命令。',
      constraints: '只使用独立 Agent 身份，不在示例中写入密钥。',
      acceptance: '新成员按文档能完成领取和一次交接。',
    },
    210,
  )
  act(api, 'pico', 'claim', 128)
  act(api, 'pico', 'handoff', 35, {
    to: 'agy',
    progress: 55,
    done: '写好身份配置和领取示例。',
    next: '补上交接示例和常见错误说明。',
  })
  const blocked = add(
    17,
    '测试日历双向同步',
    '示例应用',
    'normal',
    {
      goal: '核对跨时区日程。',
      constraints: '仅使用两个测试日历及模拟事件。',
      acceptance: '同步后双方显示同一时刻，且无重复记录。',
    },
    160,
  )
  act(blocked, 'atlas', 'claim', 130)
  act(blocked, 'atlas', 'block', 48, { progress: 30, note: '等待提供测试日历的只读权限。' })
  const page = add(
    18,
    '更新项目展示页',
    '个人站',
    'normal',
    {
      goal: '补齐项目封面与介绍文字，检查所有外链。',
      constraints: '保持既有页面结构和公开项目清单。',
      acceptance: '每个项目有封面、简介以及可用链接。',
    },
    97,
  )
  act(page, 'agy', 'claim', 60)
  act(page, 'agy', 'progress', 18, { progress: 45, note: '封面已更新，还差两段简介。' })
  add(
    19,
    '为深色模式补一轮截图测试',
    '示例应用',
    'low',
    {
      goal: '覆盖专注页、统计页和小组件。',
      constraints: '使用固定时钟和测试数据重现深色模式。',
      acceptance: '三个视图均有可复现的截图。',
    },
    52,
  )
  add(
    20,
    '整理本周的更新日志',
    '个人站',
    'normal',
    {
      goal: '按新功能、体验优化和修复分组。',
      constraints: '只列本周已发版、可公开的改动。',
      acceptance: '每项有版本、日期和用户可见的变化。',
    },
    28,
  )
  add(
    21,
    '实现任务列表的快捷筛选',
    'Relay',
    'high',
    {
      goal: '支持按项目、优先级和负责人快速定位任务。',
      constraints: '沿用现有筛选项并支持清空。',
      acceptance: '组合筛选准确，清空后恢复原列表。',
    },
    12,
  )
  events
    .sort((a, b) => b.at - a.at)
    .forEach((e, i) => {
      e.seq = events.length - i
    })

  function respond(route: string, body?: Input) {
    const url = new URL(route, 'https://preview.invalid')
    const path = url.pathname
    const discussionResult = discussion.respond(path, url.searchParams, body)
    if (discussionResult) return discussionResult
    if (path === '/board')
      return {
        actors,
        me,
        tasks: tasks.filter(t => !t.archived && canSeeTask(t, me)),
        events,
        before: null,
        revision: events.length + discussion.revision(),
        inboxUnread: discussion.unread(),
      }
    if (path === '/events') return { events, before: null }
    if (path === '/tasks' && !body) {
      const archived = url.searchParams.get('archived') === 'true'
      return { tasks: tasks.filter(t => t.archived === archived && canSeeTask(t, me)), after: null }
    }
    if (path === '/tasks' && body) {
      const task = createTask(tasks[tasks.length - 1].id + 1, body, me, actors, Date.now())
      tasks.push(task)
      events.unshift(taskEvent(task, 'create', me, events.length + 1))
      return { task }
    }
    if (path.startsWith('/agents') && body) {
      requireAdmin(me)
      const [, , id, action] = path.split('/')
      const target = id || normalizeId(body.id)
      const name = id ? actor(id).name : singleLine(body.name, '显示名', 40, true)
      if (!id) {
        check(
          !actors.some(a => a.name.toLowerCase() === name.toLowerCase() || a.id === target),
          '标识或显示名已被使用',
        )
        actors.push({
          id: target,
          name,
          active: true,
          role: body.role === 'reviewer' ? 'reviewer' : 'agent',
          createdAt: Date.now(),
        })
      }
      if (action === 'disable') {
        check(
          !tasks.some(
            t =>
              !t.archived &&
              t.stage !== 'done' &&
              (t.owner === id || t.target === id || (t.stage === 'review' && t.review?.to === id)),
          ),
          '请先交接或退回该成员的任务',
        )
      }
      const agent = actor(target)
      agent.active = action !== 'disable'
      events.unshift({
        seq: events.length + 1,
        kind: !id ? 'joined' : action === 'disable' ? 'disabled' : 'rotated',
        title: name,
        taskId: null,
        by: me.id,
        target,
        at: Date.now(),
        progress: null,
        handoff: null,
        message: '',
      })
      return { agent, token: '演示模式不会生成真实密钥' }
    }
    const match = path.match(/^\/tasks\/(\d+)(?:\/([a-z]+))?$/)
    check(match, '没有这个操作')
    const task = tasks.find(t => t.id === Number(match[1]))
    check(task && canSeeTask(task, me), '找不到任务')
    if (!body) return { task, events: events.filter(e => e.taskId === task.id), before: null }
    const action = match[2] as Action
    const next = changeTask(task, action, body, me, actors, Date.now())
    if (!('blocker' in next)) delete task.blocker
    Object.assign(task, next)
    events.unshift(taskEvent(next, action === 'complete' ? 'submit' : action, me, events.length + 1))
    return { task }
  }
  return {
    preview: true,
    request: async <T>(path: string, body?: Input) => structuredClone(respond(path, body)) as T,
    switchActor: (id: string) => {
      me = actor(id)
    },
  }
}
