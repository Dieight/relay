import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const root = fileURLToPath(new URL('..', import.meta.url))
const seed = process.env.RELAY_DEV_OWNER_TOKEN ?? 'rl_' + '0'.repeat(64)
if (!/^rl_[a-f0-9]{64}$/.test(seed)) throw Error('Use a valid development-only owner token')
const digest = createHash('sha256').update(seed).digest('hex')
const port = process.env.RELAY_DEV_PORT ?? '8791'
const inspector = process.env.RELAY_DEV_INSPECTOR_PORT ?? '9238'
for (const v of [port, inspector])
  if (!/^\d+$/.test(v) || +v < 1024 || +v > 65535) throw Error('Invalid local port')
if (port === inspector) throw Error('Development and inspector ports must differ')
console.log(
  'Local-only Relay on http://127.0.0.1:' +
    port +
    '; set RELAY_ORIGIN for the CLI. Development credentials stay on loopback.',
)
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true' }
delete env.CLOUDFLARE_API_TOKEN
delete env.CLOUDFLARE_ACCOUNT_ID
delete env.RELAY_TOKEN
const child = spawn(
  process.execPath,
  [
    'node_modules/wrangler/bin/wrangler.js',
    'dev',
    '--local',
    '--ip',
    '127.0.0.1',
    '--port',
    port,
    '--inspector-port',
    inspector,
    '--var',
    'OWNER_HASH:' + digest,
    '--no-infer-origin-from-routes',
    '--no-show-interactive-dev-session',
  ],
  {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
    env,
  },
)
child.on('exit', code => {
  process.exitCode = code ?? 1
})
