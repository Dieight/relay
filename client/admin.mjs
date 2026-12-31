import { read, openTicket } from './vault.mjs'
import { api, run } from '../public/relay.mjs'

try {
  const action = process.argv[2] ?? 'open'
  if (['migration', 'migrate', 'unmigrate'].includes(action)) {
    await run(process.argv.slice(2), () => read('admin'), 'task-board', { actor: 'admin' })
  } else {
    if (!['open', 'code'].includes(action))
      throw new Error('使用 task-board open、code、migration、migrate 或 unmigrate')
    const { ticket } = await api(read('admin'), '/tickets', {})
    if (action === 'open') openTicket(ticket)
    else console.log('一次性登录码（2 分钟有效，请勿转发）\n' + ticket)
  }
} catch (err) {
  console.error(err.message)
  process.exitCode = 1
}
