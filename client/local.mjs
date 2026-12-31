import { existsSync, rmSync } from 'node:fs'
import { read, receiverPath, saveReceiver } from './vault.mjs'
import { run, api, commandInput, reportError } from '../public/relay.mjs'
import { registerCurrent } from './current-session.mjs'

async function pair(id, args) {
  const path = receiverPath(id)
  const [action, ...options] = args
  const replace = options.includes('--replace')
  if (options.some(o => !['--replace', '--json'].includes(o)) || (action === 'wake-unpair' && replace))
    throw new Error('不支持的配对选项')
  if (action === 'wake-pair' && existsSync(path) && !replace)
    throw new Error('已有本机接收凭据，确认更换时请加 --replace')
  const token = read(id)
  const { me } = await api(token, '/me')
  if (me.id !== id || me.role !== 'agent') throw new Error('本机身份与接收端不匹配')
  const data = await api(token, '/' + action, { replace })
  if (data.actor !== id) throw new Error('配对结果与本机身份不符')
  if (action === 'wake-pair') saveReceiver(id, data.receiverKey, replace)
  else rmSync(path, { force: true })
  rmSync(path + '.pending', { force: true })
  const paired = action === 'wake-pair'
  console.log(
    options.includes('--json')
      ? JSON.stringify({ actor: id, paired })
      : '@' + id + (paired ? ' 接收端已配对，运行 relay-wake start' : ' 已解除配对'),
  )
}

let [id, ...args] = process.argv.slice(2)
try {
  if (!['codex', 'agy', 'dot', 'dot-review'].includes(id)) throw new Error('仅支持已配置的本机 agent')
  if (args[0] === '--legacy-cmd') {
    args = args.slice(1)
    // cmd.exe can discard the tail of a multiline argument before Node sees it.
    // Reject free-text write flags at this legacy entry rather than recording
    // a seemingly valid but incomplete mutation. Use JSON stdin/file instead.
    // Do not infer the action from args[0]: global flags may legally precede
    // it. Project is also free text; a truncated next filter could claim work
    // in the unintended project, so reject its direct legacy form everywhere.
    const textFlag =
      /^--(?:title|goal|constraints|acceptance|full-prompt|note|done|next|context|text|project|diagnosis|experience-entry)(?:=|$)/
    if (args.some(a => textFlag.test(a)))
      throw new Error(
        '.cmd 无法可靠传递正文，请通过 PowerShell 同名 .ps1 入口，或使用 --stdin / --file JSON；项目过滤请用原生入口',
      )
  }
  const command = await commandInput(args)
  args = command.args
  if (['wake-pair', 'wake-unpair'].includes(args[0])) await pair(id, args)
  else
    await run(args, () => read(id), id + '-task', {
      input: command.input,
      actor: id,
      ...(['codex', 'agy'].includes(id) ? { register: t => registerCurrent(id, t) } : {}),
    })
} catch (err) {
  reportError(err, args.includes('--json'))
}
