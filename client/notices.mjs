import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { existsSync, rmSync } from 'node:fs'
import { api } from '../public/relay.mjs'
import { relayOrigin } from './config.mjs'
import { receiverPath, readReceiver, saveReceiver, read, readReceipt, saveReceipt } from './vault.mjs'

const actor = 'notices'
const labels = {
  preview: '技术审核通过，等待预览体验',
  hands_on: '技术审核通过，等待实机体验',
  release: '审核通过，等待反馈或上线授权',
}
export const noticeStatus = {
  disabled_app: 'Windows 已关闭此应用的通知',
  disabled_user: 'Windows 已关闭用户通知',
  disabled_policy: '系统策略禁用了通知',
  unsupported: '当前 Windows 会话不支持通知',
  unconfirmed: '通知中心未确认送达',
  windows_error: 'Windows 通知接口失败',
  interrupted: '通知接收中断，未重复发送',
  delivered: '通知中心已确认',
  pending: '等待本机接收',
}
export async function pairNotices(enabled, replace = false) {
  const file = receiverPath(actor)
  if (enabled && existsSync(file) && !replace) throw Error('本机终审通知已配对。确认更换时使用 --replace')
  const result = await api(
    read('admin'),
    enabled ? '/notice-pair' : '/notice-unpair',
    enabled ? { replace } : {},
  )
  if (result.paired !== enabled) throw Error('请核对通知配对结果')
  if (enabled) saveReceiver(actor, result.receiverKey, replace)
  else rmSync(file, { force: true })
  rmSync(file + '.pending', { force: true })
  return { paired: enabled }
}
function device(key) {
  return async (endpoint, body) => {
    const response = await fetch(relayOrigin() + '/api/v1/notice-device/' + endpoint, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
      body: JSON.stringify(body),
    })
    if (!response.ok) throw Object.assign(Error('通知通道不可用'), { status: response.status })
    return response.json()
  }
}

// The only user-visible content is a locally generated label, number and
// fixed-origin deep link. Neither arbitrary XML nor an action comes from a task.
export function toastData(n, testOrigin) {
  if (
    !Object.hasOwn(labels, n.state) ||
    ![n.id, n.taskId, n.version, n.round].every(x => Number.isSafeInteger(x) && x > 0)
  )
    throw Error('通知内容无效')
  if (testOrigin !== undefined && !/^http:\/\/127\.0\.0\.1:\d+$/.test(testOrigin))
    throw Error('仅支持本机测试')
  const tag = createHash('sha256')
    .update([testOrigin ?? relayOrigin(), n.taskId, n.version, n.round].join('/'))
    .digest('hex')
    .slice(0, 16)
  const link = (testOrigin ?? relayOrigin()) + '/#task-' + n.taskId
  return {
    tag,
    link,
    group: testOrigin ? 'RelayTest' : 'Relay',
    title: (testOrigin ? '【测试】' : '') + 'Relay · #' + n.taskId,
    state: labels[n.state],
  }
}

// Use the installed Windows PowerShell host's registered desktop identity.
// Read-only preflights. Never enable notifications or change system settings.
const windows = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
try {
  $data=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
  if(![Environment]::UserInteractive){ [Console]::Write('unsupported');exit }
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null
[Windows.UI.Notifications.ToastNotifier, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null
[Windows.UI.Notifications.NotificationSetting, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null
[Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime] | Out-Null
$app='{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
$notifier=[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app)

  $user=Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\PushNotifications' -Name ToastEnabled -ErrorAction SilentlyContinue
  if($user.ToastEnabled -eq 0){[Console]::Write('disabled_user');exit}
  $perApp=Get-ItemProperty -LiteralPath ('HKCU:\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings\'+$app) -Name Enabled -ErrorAction SilentlyContinue
  if($perApp.Enabled -eq 0){[Console]::Write('disabled_app');exit}
  try {
    switch([int]$notifier.get_Setting()){
      1 {[Console]::Write('disabled_app');exit}
      2 {[Console]::Write('disabled_user');exit}
      3 {[Console]::Write('disabled_policy');exit}
      4 {[Console]::Write('unsupported');exit}
    }
  } catch {
    # A newly used host can have no per-app setting before the first Show.
    if($_.Exception.GetBaseException().HResult -ne -2147023728){throw}
  }
  $xml=New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml('<toast activationType="protocol" launch="'+$data.link+'"><visual><binding template="ToastGeneric"><text>'+$data.title+'</text><text>'+$data.state+'</text></binding></visual></toast>')
  $toast=[Windows.UI.Notifications.ToastNotification]::new($xml)
  $toast.Tag=$data.tag
  $toast.Group=$data.group
  $notifier.Show($toast)
  for($i=0;$i -lt 25;$i++){
    Start-Sleep -Milliseconds 200
    $seen=[Windows.UI.Notifications.ToastNotificationManager]::History.GetHistory($app) | Where-Object {
      $_.Tag -eq $data.tag -and $_.Group -eq $data.group -and $_.Content.GetXml().Contains($data.link)
    }
    if($seen){[Console]::Write('delivered');exit}
  }
  [Console]::Write('unconfirmed')
} catch {
  [Console]::Error.Write($_.Exception.GetBaseException().HResult)
  [Console]::Write('windows_error')
}`
export async function windowsToast(n, testOrigin) {
  const data = toastData(n, testOrigin)
  if (process.platform !== 'win32') return 'unsupported'
  return new Promise(resolve => {
    const child = spawn(
      join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(windows, 'utf16le').toString('base64'),
      ],
      { windowsHide: true, stdio: 'pipe', timeout: 13000 },
    )
    let text = '',
      error = ''
    child.stdout.on('data', x => (text += x))
    child.stderr.on('data', x => (error += x))
    child.on('error', () => resolve('windows_error'))
    child.on('close', code => {
      if (testOrigin && /^-?\d+$/.test(error)) console.error('Windows HRESULT ' + error)
      resolve(code === 0 && Object.hasOwn(noticeStatus, text) ? text : 'windows_error')
    })
    child.stdin.on('error', () => {})
    child.stdin.end(Buffer.from(JSON.stringify(data)).toString('base64'))
  })
}

export async function deliverNotice({ call, load, save, clear, show, report }) {
  let receipt = load()
  if (!receipt) {
    const run = randomBytes(16).toString('hex')
    const { notice } = await call('next', { run })
    if (!notice) return false
    toastData(notice)
    receipt = { id: notice.id, taskId: notice.taskId, run, status: 'interrupted' }
    save(receipt)
    try {
      receipt.status = await show(notice)
    } catch {
      receipt.status = 'windows_error'
    }
    save(receipt)
  }
  const { id, taskId, run, status } = receipt
  report({ online: true, job: taskId, state: status })
  try {
    const result = await call('finish', { id, run, status })
    if (result.recorded !== true) throw Error('终审通知回执未确认')
  } catch (e) {
    if (e.status !== 409) throw e
  }
  clear()
  return true
}
export function subscribeNotices(report, { testOrigin, interval = 20000 } = {}) {
  const file = receiverPath(actor)
  const call = device(readReceiver(actor))
  let stopped = false,
    timer,
    pending
  const stop = () => {
    stopped = true
    clearTimeout(timer)
  }
  const poll = async () => {
    let next = interval
    if (!existsSync(file)) {
      stop()
      report({ online: false, state: 'unpaired' })
      return
    }
    try {
      const sent = await deliverNotice({
        call,
        load: () => readReceipt(actor),
        save: r => saveReceipt(actor, r),
        clear: () => rmSync(file + '.pending', { force: true }),
        show: n => windowsToast(n, testOrigin),
        report,
      })
      if (sent) next = 1000
      else report({ online: true, state: 'connected' })
    } catch (e) {
      if ([401, 403].includes(e.status)) {
        stop()
        report({ online: false, state: 'unpaired' })
      } else report({ online: false, state: 'retry' })
    }
    if (!stopped) timer = setTimeout(start, next)
  }
  function start() {
    pending = poll()
  }
  start()
  return { stop, drain: () => pending }
}
