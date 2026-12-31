import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { instancePath } from './config.mjs'
import { readReceiver } from './vault.mjs'
import { deviceApi } from './wake-receiver.mjs'
import { records, registerBinding, selectDirectory, verifyCaller } from './wake-sessions.mjs'
import { binary, continuationContext } from './wake-model.mjs'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Inspect only the invoking process chain. Do not enumerate conversations or
// match arbitrary prompt text. AGY's shared server and "continue" are ambiguous.
function caller(target) {
  if (process.platform !== 'win32') return
  const script = String.raw`
    $ErrorActionPreference='Stop'
    $p=Get-CimInstance Win32_Process -Filter "ProcessId=$PID"
    for($n=0;$p -and $n -lt 7;$n++){
      $parent=Get-CimInstance Win32_Process -Filter ("ProcessId="+$p.ParentProcessId)
      if(!$parent -or $parent.CreationDate -gt $p.CreationDate){break}
      $p=$parent
      if($p.Name -eq 'codex.exe') { [Console]::Write('codex'); break }
      if($p.Name -eq 'agy.exe'){
        if($p.ExecutablePath -eq $env:RELAY_EXPECTED_AGY -and $p.CommandLine -match '^\s*(?:"[^"]+"|\S+)\s+--no-server\s+(?:--conversation|--resume|-r)(?:\s+|=)"?([0-9a-f-]{36})"?\s*$') {
          [Console]::Write($Matches[1])
        }
        break
      }
    }`
  const probe = spawnSync(
    join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      windowsHide: true,
      timeout: 7000,
      encoding: 'utf8',
      env: { ...process.env, RELAY_EXPECTED_AGY: binary('agy') },
    },
  )
  if (probe.status !== 0) return
  if (target === 'agy') return uuid.test(probe.stdout) ? probe.stdout : undefined
  const id = process.env.CODEX_THREAD_ID
  if (
    probe.stdout === 'codex' &&
    uuid.test(id) &&
    (!process.env.CODEX_SESSION_ID || process.env.CODEX_SESSION_ID === id)
  )
    return id
}

export async function registerCurrent(target, task, runtime = {}) {
  const fail = message => ({ bound: false, message })
  if (
    !['codex', 'agy'].includes(target) ||
    task.owner !== target ||
    task.accountId !== 'relay-home' ||
    task.visibility !== 'private' ||
    task.archived ||
    !['active', 'blocked'].includes(task.stage) ||
    !Number.isSafeInteger(task.id)
  )
    return fail('当前工单不符合本机登记范围。')
  const root = runtime.root ?? instancePath('wake')
  const scope = join(root, 'bindings', task.id + '.json')
  if (!existsSync(scope)) return fail('未绑定目录。请先在本机授权确切目录，或用 continue-bind 登记空闲会话。')
  const b = JSON.parse(readFileSync(scope, 'utf8'))
  let dir
  try {
    dir = selectDirectory(root, runtime.cwd ?? process.cwd())
  } catch {
    return fail('请在已授权的独立项目目录中运行 take，未登记其他目录。')
  }
  if (
    b.target !== target ||
    b.task !== task.id ||
    !Number.isFinite(b.expires) ||
    b.expires <= Date.now() ||
    realpathSync(b.dir) !== b.dir ||
    b.dir.toLowerCase() !== dir.toLowerCase()
  )
    return fail('本机目录授权不符或已过期，请在已授权的专属工作目录内重试。')
  const id = (runtime.caller ?? caller)(target)
  if (!uuid.test(id))
    return fail('无法证实当前专属会话。请在空闲后用 relay-wake continue-bind 指明确切会话。')
  const verify = runtime.verify ?? verifyCaller
  try {
    verify(target, id, dir)
  } catch {
    return fail('当前会话与本机项目或运行状态不符，未登记。')
  }
  const call = runtime.call ?? deviceApi(readReceiver(target))
  const active = (await call('/session/' + task.id)).sessions.filter(
    s => s.purpose === 'takeover' && (!s.expires || s.expires > Date.now()),
  )
  if (active.length) {
    const prior = records(root).find(r => r.epoch === active[0].epoch)
    if (
      active.length !== 1 ||
      prior?.target !== target ||
      prior.task !== task.id ||
      prior.purpose !== 'takeover' ||
      prior.sender !== active[0].sender ||
      prior.kind !== active[0].kind ||
      prior.state !== 'ready' ||
      prior.id?.toLowerCase() !== id.toLowerCase() ||
      prior.dir !== dir
    )
      return fail('已有其他执行路由，请核对原会话，未覆盖。')
  } else {
    await registerBinding(
      root,
      {
        task: task.id,
        target,
        sender: 'admin',
        purpose: 'takeover',
        dir,
        id,
        currentVersion: task.version,
        ...(task.workflow?.specRevision
          ? { contextHash: continuationContext({ id: task.id, specRevision: task.workflow.specRevision }) }
          : {}),
      },
      call,
      verify,
    )
  }
  const grant = task.continuationGrant
  const automatic =
    grant?.owner === target &&
    grant.expiresAt > Date.now() &&
    grant.remaining > 0 &&
    task.executionPlan?.mode !== 'interactive'
  return {
    bound: true,
    automatic,
    message: automatic ? '已登记本会话，退回后按授权续办。' : '已登记本会话，未开启自动续办。',
  }
}
