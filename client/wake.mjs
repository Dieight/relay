import { spawn } from 'node:child_process'
import { createServer, createConnection } from 'node:net'
import {
  existsSync,
  readdirSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  realpathSync,
  lstatSync,
  renameSync,
  appendFileSync,
  statSync,
} from 'node:fs'
import { join, resolve, parse } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { receiverPath, readReceiver, readReceipt, saveReceipt } from './vault.mjs'
import { Delivery, subscribe, deviceApi } from './wake-receiver.mjs'
import { invoke, binary, cleanEnvironment, clearMaterial } from './wake-model.mjs'
import { records, registerBinding, selectDirectory, verifyProvider } from './wake-sessions.mjs'
import { commandInput } from '../public/relay.mjs'
import { instancePath, relayOrigin } from './config.mjs'
import { noticeStatus, pairNotices, subscribeNotices } from './notices.mjs'

const root = instancePath('wake')
const pipe =
  '\\\\.\\pipe\\RelayWorkspace-Relay-Wake-' +
  createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 20)
const agents = ['codex', 'agy']
const help = `Relay Wake  /  本机唤醒接收端
  relay-wake start | status | stop | restart      本次 Windows 登录会话
  relay-wake notify-on [--replace] | notify-off  管理员配对或撤销本机终审通知
  relay-wake bind 工单号 --to agy --dir 已授权目录
  relay-wake unbind 工单号
  relay-wake bindings
  relay-wake continue-bind 工单号 --to agy --id 已确认会话UUID --dir 确切Git项目目录 --confirm-idle
  relay-wake sessions 工单号 --to agy
  relay-wake session-bind 工单号 --to agy --from codex --purpose ask --id 本机会话UUID --dir 已授权项目目录 --confirm-idle
  relay-wake session-unbind 工单号 --to agy --from codex --purpose ask
  本机会话仅作用于指定发送者/接收者/工单/用途，换绑重新运行 session-bind。24 小时有效。
  codex-task wake-pair                           由 Agent 本人配对
  codex-task wake-unpair                         由 Agent 本人撤销
问答仅只读指定上下文。接手需要已授权的定向交接，默认使用独立目录。
工作目录  ${root}\\work\\工单号\\唤醒编号
仅本机可选绑定已有项目，有效期 24 小时。绑定不授予接手权限。`
const receivers = [...agents, 'notices']
const configured = () => receivers.filter(actor => existsSync(receiverPath(actor)))
function record(actor, entry) {
  // No keys, model output, paths, command lines, or ticket contents in logs.
  const log = join(root, 'receiver.log')
  try {
    if (existsSync(log) && statSync(log).size > 512 * 1024) renameSync(log, log + '.1')
    const { job, state } = entry
    appendFileSync(log, JSON.stringify({ time: new Date().toISOString(), actor, job, state }) + '\n')
  } catch {}
}
export async function serve(noticeOptions) {
  const states = {},
    services = []
  let stopping = false
  const server = createServer(socket => {
    socket.setTimeout(3000, () => socket.destroy())
    socket.on('error', () => {})
    socket.once('data', data => {
      if (data.toString() === 'stop') {
        socket.end('{"stopping":true}')
        void stop()
      } else
        socket.end(
          JSON.stringify({ pid: process.pid, uptime: Math.round(process.uptime()), receivers: states }),
        )
    })
  })
  async function stop() {
    if (stopping) return
    stopping = true
    for (const service of services) service.stop()
    await Promise.race([
      Promise.allSettled(services.map(s => s.drain())),
      delay(18000, undefined, { ref: false }),
    ])
    server.close(() => process.exit(0))
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  await new Promise((resolve, reject) => server.once('error', reject).listen(pipe, resolve))
  for (const actor of configured()) {
    const status = (states[actor] = { online: false, state: 'connecting', job: null })
    const report = entry => {
      if (entry.state === 'running') status.job = entry.job
      if (['invalidated', 'failed', 'replied'].includes(entry.state)) status.job = null
      if (typeof entry.online === 'boolean') status.online = entry.online
      if (actor === 'notices' && entry.job)
        status.lastNotice = { task: entry.job, status: entry.state, at: Date.now() }
      status.state = entry.state
      status.at = Date.now()
      if (actor !== 'notices' || entry.state !== 'connected') record(actor, entry)
    }
    try {
      if (actor === 'notices') {
        services.push(subscribeNotices(report, noticeOptions))
        continue
      }
      if (!existsSync(binary(actor))) {
        report({ state: 'missing_cli' })
        continue
      }
      const key = readReceiver(actor)
      const delivery = new Delivery({
        actor,
        continuationProtocol: 1,
        compactProtocol: 1,
        clearMaterial,
        call: deviceApi(key),
        read: () => readReceipt(actor),
        write: value => saveReceipt(actor, value),
        clear: () => rmSync(receiverPath(actor) + '.pending', { force: true }),
        invoke: (job, signal, confirm, runtime) => invoke(job, root, signal, confirm, runtime),
        report,
      })
      services.push(subscribe(key, delivery, report))
    } catch {
      report({ state: 'pair_error' })
    }
  }
}
async function request(action = 'status') {
  return new Promise((resolve, reject) => {
    const client = createConnection(pipe)
    let text = ''
    client.setTimeout(4500, () => client.destroy(Error('接收端未响应')))
    client.on('connect', () => client.write(action))
    client.on('data', part => {
      text += part.toString()
      if (text.length > 8000) client.destroy(Error('接收端响应异常'))
    })
    client.on('error', e => (['ENOENT', 'ECONNREFUSED'].includes(e.code) ? resolve(null) : reject(e)))
    client.on('end', () => {
      try {
        resolve(JSON.parse(text))
      } catch {
        reject(Error('本机接收端响应异常'))
      }
    })
  })
}
async function start() {
  if (!configured().length) throw Error('请先由接收方使用自己的命令行 wake-pair')
  if (!(await request())) {
    const child = spawn(process.execPath, [import.meta.filename, 'serve'], {
      cwd: root,
      windowsHide: true,
      detached: true,
      stdio: 'ignore',
      env: {
        ...cleanEnvironment(),
        RELAY_ORIGIN: relayOrigin(),
        ...(process.env.RELAY_PROJECTS_ROOT ? { RELAY_PROJECTS_ROOT: process.env.RELAY_PROJECTS_ROOT } : {}),
      },
    })
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    child.unref()
  }
  const until = Date.now() + 18000
  do {
    await delay(400)
    const status = await request()
    if (status && configured().every(a => status.receivers[a]?.online)) return status
  } while (Date.now() < until)
  const status = await request()
  if (!status) throw Error('接收端未启动，请检查命令安装位置')
  return status
}
async function stop() {
  if (!(await request('stop'))) return
  const until = Date.now() + 24000
  while (Date.now() < until) {
    await delay(200)
    if (!(await request())) return
  }
  throw Error('接收端尚未退出，请先检查正在进行的任务')
}
function show(status, json) {
  if (json) return console.log(JSON.stringify(status ?? { stopped: true, paired: configured() }))
  if (!status) return console.log('接收端已停止。已配对 ' + (configured().join('、') || '无'))
  const titles = {
    ...noticeStatus,
    connected: '已连接',
    running: '运行中',
    reconnecting: '重连中',
    unpaired: '配对已失效',
    missing_cli: '未找到模型命令',
    pair_error: '需重新配对',
    replied: '已回复',
    failed: '上次未成功',
    connecting: '连接中',
    retry: '稍后重发回执',
    invalidated: '请求已失效',
  }
  console.log('Relay Wake · 本机进程 ' + status.pid)
  for (const actor of receivers) {
    const r = status.receivers[actor]
    console.log(
      (actor === 'notices' ? '终审通知' : '@' + actor) +
        '  ' +
        (r
          ? (r.online ? '在线' : '离线') + ' · ' + (titles[r.state] ?? r.state) + (r.job ? ' #' + r.job : '')
          : configured().includes(actor)
            ? '重启后生效'
            : '未配对'),
    )
    if (r?.lastNotice)
      console.log(
        '  #' + r.lastNotice.task + ' · ' + (noticeStatus[r.lastNotice.status] ?? r.lastNotice.status),
      )
  }
}
function binding(action, args) {
  const base = join(root, 'bindings')
  mkdirSync(base, { recursive: true })
  if (action === 'bindings') {
    for (const name of readdirSync(base).filter(n => /^\d+\.json$/.test(n))) {
      const b = JSON.parse(readFileSync(join(base, name), 'utf8'))
      console.log(
        '#' +
          b.task +
          ' @' +
          b.target +
          '  ' +
          b.dir +
          ' · ' +
          (Date.now() > b.expires ? '已过期' : new Date(b.expires).toLocaleString()),
      )
    }
    return
  }
  const [raw, to, target, flag, path] = args
  if (!/^[1-9]\d{0,14}$/.test(raw)) throw Error('请指定正确的工单号')
  const file = join(base, raw + '.json')
  if (action === 'unbind' && args.length === 1) {
    rmSync(file, { force: true })
    console.log('已解除本机目录绑定')
    return
  }
  if (action !== 'bind' || args.length !== 5 || to !== '--to' || flag !== '--dir' || !agents.includes(target))
    throw Error(help)
  const dir = realpathSync(resolve(path))
  const unsafe = [
    parse(dir).root,
    process.env.USERPROFILE,
    process.env.LOCALAPPDATA,
    process.env.APPDATA,
    process.env.SystemRoot,
    root,
    process.env.RELAY_PROJECTS_ROOT,
  ]
  if (
    !lstatSync(dir).isDirectory() ||
    unsafe.some(p => p?.toLowerCase() === dir.toLowerCase()) ||
    [process.env.SystemRoot, process.env.APPDATA, process.env.LOCALAPPDATA].some(
      p => p && dir.toLowerCase().startsWith(p.toLowerCase() + '\\'),
    )
  )
    throw Error('请选择单个独立项目工作目录')
  if (existsSync(file)) throw Error('已有绑定，请核对后先 unbind')
  const temp = file + '.' + randomBytes(5).toString('hex') + '.tmp'
  writeFileSync(temp, JSON.stringify({ task: Number(raw), dir, target, expires: Date.now() + 86400000 }), {
    flag: 'wx',
  })
  renameSync(temp, file)
  console.log('#' + raw + ' → @' + target + ' · ' + dir + '（24 小时，不改变 Relay 授权）')
}
export async function sessionCommand(action, args, runtime = {}) {
  const localRoot = runtime.root ?? root
  const getCall = runtime.getCall ?? (target => deviceApi(readReceiver(target)))
  const verify = runtime.verify ?? verifyProvider
  const write = runtime.write ?? console.log
  const [raw, ...options] = args
  if (!/^[1-9]\d{0,14}$/.test(raw)) throw Error('请指定工单号')
  const task = Number(raw),
    values = {}
  for (let i = 0; i < options.length; i++) {
    const key = options[i]
    if (
      Object.hasOwn(values, key) ||
      !['--to', '--from', '--purpose', '--id', '--dir', '--confirm-idle', '--json'].includes(key)
    )
      throw Error(help)
    if (['--confirm-idle', '--json'].includes(key)) values[key] = true
    else if (options[i + 1] && !options[i + 1].startsWith('--')) values[key] = options[++i]
    else throw Error(help)
  }
  const target = values['--to']
  if (!agents.includes(target)) throw Error('请选择 --to codex 或 agy')
  const call = getCall(target)
  if (action === 'sessions') {
    if (Object.keys(values).some(k => !['--to', '--json'].includes(k))) throw Error(help)
    const remote = await call('/session/' + task)
    const local = records(localRoot)
    const sessions = remote.sessions.map(s => ({
      sender: s.sender,
      purpose: s.purpose,
      mode: s.kind,
      expiresAt: s.expires,
      local: local.find(r => r.epoch === s.epoch)?.state ?? 'not_created_or_missing',
    }))
    write(
      values['--json']
        ? JSON.stringify({ task, target, sessions })
        : '工单 #' +
            task +
            ' @' +
            target +
            ' 会话路由\n' +
            (sessions
              .map(
                s =>
                  '@' +
                  s.sender +
                  ' · ' +
                  s.purpose +
                  ' · ' +
                  s.mode +
                  ' · ' +
                  s.local +
                  (s.expiresAt ? ' · 有效至 ' + new Date(s.expiresAt).toLocaleString() : ''),
              )
              .join('\n') || '暂无会话路由'),
    )
    return
  }
  const simple = action === 'continue-bind'
  if (
    simple &&
    Object.keys(values).some(k => !['--to', '--id', '--dir', '--confirm-idle', '--json'].includes(k))
  )
    throw Error(help)
  const sender = simple ? 'admin' : values['--from'],
    purpose = simple ? 'takeover' : values['--purpose']
  if (
    !['admin', 'codex', 'agy'].includes(sender) ||
    sender === target ||
    !['ask', 'takeover'].includes(purpose)
  )
    throw Error('请指定独立发起人 --from 与用途 --purpose')
  if (action === 'session-unbind') {
    if (Object.keys(values).some(k => !['--to', '--from', '--purpose', '--json'].includes(k)))
      throw Error(help)
    const selected = (await call('/session/' + task)).sessions.find(
      s => s.sender === sender && s.purpose === purpose && s.kind === 'bound',
    )
    const result = await call('/session', {
      taskId: task,
      sender,
      purpose,
      sessionMode: 'bound',
      enabled: false,
      epoch: selected?.epoch,
    })
    if (result?.updated !== true) throw Error('服务端解绑结果无法确认，请重新查看路由')
    write(
      values['--json']
        ? JSON.stringify({
            updated: true,
            replayed: result?.replayed === true,
            task,
            target,
            sender,
            purpose,
            bound: false,
          })
        : '已解绑；原模型会话与历史保留。',
    )
    return
  }
  if (!values['--confirm-idle'] || !values['--id'] || !values['--dir'])
    throw Error('请明确本机会话 ID、工作目录并确认当前空闲、历史适合此工单')
  const dir = selectDirectory(localRoot, values['--dir'])
  if (purpose === 'takeover') {
    const file = join(localRoot, 'bindings', task + '.json')
    if (simple) {
      // A single-step registration still requires an explicit exact idle session
      // and real project directory; it never guesses a recent or active chat.
      if (!existsSync(join(dir, '.git')))
        throw Error('请选择当前会话对应的单个 Git 工作树根目录；其他项目使用已有明确绑定方式')
      verify(target, values['--id'], dir)
      const remote = await call('/session/' + task)
      const current = remote.sessions.find(
        s => s.sender === 'admin' && s.purpose === 'takeover' && s.kind === 'bound',
      )
      if (current) {
        const saved = records(localRoot).find(r => r.epoch === current.epoch)
        if (
          !saved ||
          saved.id.toLowerCase() !== values['--id'].toLowerCase() ||
          saved.dir.toLowerCase() !== dir.toLowerCase()
        )
          throw Error('工单已有其他会话路由；请先确认后再更换，不覆盖现有绑定')
        // Existing directory and exact session are checked below as well.
      }
      if (!existsSync(file)) {
        if (current) throw Error('原会话路由缺少本机目录，请用已有流程核对并恢复，不擅自重建')
        mkdirSync(join(localRoot, 'bindings'), { recursive: true })
        writeFileSync(file, JSON.stringify({ task, dir, target, expires: Date.now() + 86400000 }), {
          flag: 'wx',
        })
      }
      if (current) {
        const local = JSON.parse(readFileSync(file, 'utf8'))
        if (
          local.target !== target ||
          local.task !== task ||
          local.expires <= Date.now() ||
          local.dir.toLowerCase() !== dir.toLowerCase()
        )
          throw Error('原目录授权不一致或已过期')
        write(
          values['--json']
            ? JSON.stringify({ updated: true, replayed: true, task, target, sender, purpose, bound: true })
            : '此工单已登记同一原会话，无需重复绑定。',
        )
        return
      }
    }
    const binding = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
    if (
      !binding ||
      binding.target !== target ||
      binding.task !== task ||
      binding.expires <= Date.now() ||
      binding.dir.toLowerCase() !== dir.toLowerCase()
    )
      throw Error('请先用 relay-wake bind 为此接手用途授权相同的独立项目目录')
  }
  const result = await registerBinding(
    localRoot,
    { task, target, sender, purpose, id: values['--id'], dir },
    call,
    verify,
  )
  write(
    values['--json']
      ? JSON.stringify({
          updated: true,
          replayed: result.replayed,
          task,
          target,
          sender,
          purpose,
          bound: true,
        })
      : '已绑定本机指定会话，原历史仅由模型本地恢复，24 小时有效。',
  )
}
async function main(commandArgs) {
  const [action, ...args] = commandArgs
  if (!action || ['--help', 'help', '-h'].includes(action)) return console.log(help)
  if (process.platform !== 'win32') throw Error('此接收端仅用于本机 Windows')
  mkdirSync(root, { recursive: true })
  if (['bind', 'unbind', 'bindings'].includes(action)) return binding(action, args)
  if (['sessions', 'session-bind', 'session-unbind', 'continue-bind'].includes(action))
    return sessionCommand(action, args)
  if (['notify-on', 'notify-off'].includes(action)) {
    if (args.length && !(action === 'notify-on' && args.length === 1 && args[0] === '--replace'))
      throw Error(help)
    const { paired } = await pairNotices(action === 'notify-on', args.includes('--replace'))
    return console.log(
      paired ? '已配对终审通知。请在接收端空闲时启动或重启 relay-wake。' : '终审通知已撤销。',
    )
  }
  if (args.length > 1 || args.some(a => a !== '--json')) throw Error(help)
  if (action === 'serve') return serve()
  const json = args[0] === '--json'
  if (action === 'stop' || action === 'restart') await stop()
  if (action === 'start' || action === 'restart') return show(await start(), json)
  if (action === 'status' || action === 'stop') return show(await request(), json)
  throw Error(help)
}
if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]).toLowerCase() === realpathSync(import.meta.filename).toLowerCase()
) {
  let args = process.argv.slice(2)
  try {
    const command = await commandInput(args)
    args = command.args
    if (args.includes('--stdin')) throw Error('relay-wake 不接受任务写入 JSON')
    await main(args)
  } catch (e) {
    const message = e.code === 'EADDRINUSE' ? '接收端已在运行' : e.message
    console.error(
      args.includes('--json')
        ? JSON.stringify({ error: { message, code: e.code ?? 'cli', status: e.status ?? null } })
        : message,
    )
    process.exitCode = 1
  }
}
