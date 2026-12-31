// Install this coordinator outside development worktrees; never run source deployment
// code from a branch with privileged environment variables.
import { readFile, readdir, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { resolve, join, basename, dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { ReleaseGuard, requireThat } from './guard.mjs'
import { CloudflareRelay, validateTarget } from './cloudflare.mjs'
import { ownerHash, read } from './vault.mjs'

const digest = b => createHash('sha256').update(b).digest('hex')
const stateRoot = resolve(dirname(import.meta.filename), '../state')
const configRoot = resolve(dirname(import.meta.filename), '../policy.json')
const site = 'relay'
let production
const operationCodes = new Set([
  'status',
  'live',
  'adopt',
  'plan',
  'rehearse',
  'publish',
  'reconcile',
  'break-lock',
])
const safeEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) =>
        !/(cloudflare|^cf_|^relay_(?:token|origin)$|github_token|gh_token|^npm_token$|^node_options$)/i.test(
          k,
        ),
    ),
  )
const git = (cwd, args) => {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
    env: safeEnv(),
  })
  if (r.status !== 0) throw Error('Git 操作失败：' + args[0])
  return r.stdout.trim()
}
function execute(cwd, file, args, env, timeout = 240000) {
  const r = spawnSync(file, args, {
    cwd,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  })
  // Do not echo build or provider output: it may include credentials. On failure retain the candidate
  // branch and use normal unprivileged development to diagnose tests.
  if (r.status !== 0) {
    const err = Error(
      file === process.execPath
        ? 'Node 命令执行失败（' + (r.status ?? r.error?.code ?? 'unknown') + '）'
        : '验证/构建失败',
    )
    err.code = 'step_failed'
    throw err
  }
  return r
}
async function artifact(dir) {
  const dist = join(dir, 'dist')
  const index = await readFile(join(dist, 'index.html'), 'utf8')
  const assets = (await readdir(join(dist, 'assets'), { withFileTypes: true }))
    .filter(e => e.isFile())
    .map(e => 'assets/' + e.name)
  const manifest = { indexRefs: [...index.matchAll(/\/assets\/[\w.-]+/g)].map(m => m[0]), files: {} }
  requireThat(manifest.indexRefs.length > 0, 'artifact', '生产构建没有资源引用')
  for (const rel of ['agents.md', 'relay.mjs', ...assets.sort()])
    manifest.files[rel] = digest(await readFile(join(dist, rel)))
  return manifest
}
async function verifyAssets(a) {
  requireThat(a?.indexRefs?.length && a?.files?.['relay.mjs'], 'artifact', '缺少可核验制品清单')
  const request = async p => {
    const u = production + '/' + p + '?verify=' + Date.now()
    const r = await fetch(u, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30000) })
    requireThat(r.ok, 'live_asset', '生产资源不可读：' + p)
    return Buffer.from(await r.arrayBuffer())
  }
  const index = await request('')
  for (const ref of a.indexRefs) requireThat(index.includes(ref), 'live_index', '线上首页资源版本尚未匹配')
  // Includes all JS chunks so a stale demo/client isn't mistaken for the intended build.
  for (const [rel, hash] of Object.entries(a.files))
    requireThat(digest(await request(rel)) === hash, 'live_asset', '线上资源校验失败：' + rel)
  const response = await fetch(production + '/api/v1/me', {
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + read('admin') },
    signal: AbortSignal.timeout(30000),
  })
  requireThat(
    response.ok && (await response.json()).me?.id === 'admin',
    'live_auth',
    '管理员身份线上验证失败',
  )
}
const expectedFrom = v => {
  const pattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
  requireThat(
    pattern.test(v.deployment ?? '') && pattern.test(v.version ?? ''),
    'expected',
    '需要显式提供 --deployment 和 --version 两个完整 UUID',
  )
  return { deployment: v.deployment.toLowerCase(), version: v.version.toLowerCase() }
}
async function main() {
  const {
    values: v,
    positionals: [action, ...extra],
  } = parseArgs({
    allowPositionals: true,
    options: {
      commit: { type: 'string' },
      deployment: { type: 'string' },
      version: { type: 'string' },
      disposition: { type: 'string' },
      id: { type: 'string' },
      'baseline-dist': { type: 'string' },
    },
  })
  requireThat(
    operationCodes.has(action) && !extra.length,
    'usage',
    '使用 status | live | plan | adopt | rehearse | publish | reconcile | break-lock。详见发布者说明',
  )
  const policy = JSON.parse(await readFile(configRoot, 'utf8'))
  requireThat(
    policy.site === site && policy.host === process.env.COMPUTERNAME && typeof policy.repo === 'string',
    'coordinator',
    '当前并非配置的唯一发布协调机',
  )
  const { hostname, worker } = validateTarget(policy.target)
  production = 'https://' + hostname
  process.env.RELAY_ORIGIN = production
  const repo = policy.repo
  const g = {
    commitExists: async sha => {
      requireThat(git(repo, ['rev-parse', sha + '^{commit}']) === sha, 'commit', '不是真实的固定源码提交')
    },
    descends: (base, sha) =>
      spawnSync('git', ['merge-base', '--is-ancestor', base, sha], {
        cwd: repo,
        windowsHide: true,
        env: safeEnv(),
      }).status === 0,
  }
  const noCloud = ['status', 'break-lock'].includes(action)
  const cf = noCloud
    ? null
    : new CloudflareRelay(process.env.CLOUDFLARE_API_TOKEN?.trim(), fetch, policy.target)
  const stagingRoot = join(stateRoot, 'staging')
  async function prepare(commit, id) {
    await mkdir(stagingRoot, { recursive: true })
    const folder = await mkdtemp(join(stagingRoot, 'candidate-'))
    const candidate = join(folder, 'src')
    let added = false
    const dispose = async () => {
      if (added) {
        const r = spawnSync('git', ['worktree', 'remove', '--force', candidate], {
          cwd: repo,
          env: safeEnv(),
          windowsHide: true,
          timeout: 30000,
        })
        if (r.status !== 0) return // preserve for operator inspection, never delete another worktree
      }
      if (dirname(folder) === stagingRoot && /^candidate-[\w]{6}$/.test(basename(folder)))
        await rm(folder, { force: true, recursive: true, maxRetries: 2, retryDelay: 100 })
    }
    try {
      git(repo, ['worktree', 'add', '--detach', candidate, commit])
      added = true
      requireThat(
        git(candidate, ['rev-parse', 'HEAD']) === commit && !git(candidate, ['status', '--porcelain']),
        'candidate',
        '候选工作区不干净',
      )
      const cfg = JSON.parse(await readFile(join(candidate, 'wrangler.jsonc'), 'utf8'))
      requireThat(
        cfg.name === worker &&
          cfg.vars?.RELAY_HOST === hostname &&
          cfg.routes?.length === 1 &&
          cfg.routes[0].pattern === hostname &&
          cfg.routes[0].custom_domain === true &&
          cfg.workers_dev === false &&
          cfg.preview_urls === false &&
          cfg.keep_vars === true &&
          cfg.assets?.directory === './dist' &&
          cfg.main === 'server/index.ts',
        'target',
        '候选部署目标与协调者固定配置不匹配',
      )
      const env = safeEnv()
      env.WRANGLER_SEND_METRICS = 'false'
      env.WRANGLER_HIDE_BANNER = 'true'
      const npm =
        process.platform === 'win32'
          ? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
          : 'npm'
      const npmRun = (args, timeout) =>
        process.platform === 'win32'
          ? execute(candidate, process.execPath, [npm, ...args], env, timeout)
          : execute(candidate, npm, args, env, timeout)
      npmRun(['ci', '--no-audit', '--no-fund'], 300000)
      npmRun(['test'], 240000)
      npmRun(['run', 'build'], 240000)
      requireThat(
        git(candidate, ['rev-parse', 'HEAD']) === commit && !git(candidate, ['status', '--porcelain']),
        'candidate',
        '验证期间源码发生变化',
      )
      const a = await artifact(candidate)
      return { candidate, artifact: a, dispose }
    } catch (e) {
      await dispose()
      throw e
    }
  }
  const provider = {
    current: () => cf.current(),
    prepare,
    dryRun: async p => {
      const env = { ...safeEnv(), WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true' }
      execute(
        p.candidate,
        process.execPath,
        [
          'node_modules/wrangler/bin/wrangler.js',
          'deploy',
          '--dry-run',
          '--no-autoconfig',
          '--var',
          'OWNER_HASH:' + '0'.repeat(64),
        ],
        env,
      )
    },
    verifyBaseline: async (commit, actual, known) => {
      // Initial adoption: explicitly identify the previously verified build. The active provider IDs
      // MUST match and all immutable output hashes must verify. No automatic title-to-commit guess.
      if (known) {
        await verifyAssets(known)
        return known
      }
      if (v['baseline-dist']) {
        const dir = resolve(v['baseline-dist'])
        requireThat(
          git(dir, ['rev-parse', 'HEAD']) === commit && !git(dir, ['status', '--porcelain']),
          'baseline',
          '接管构建不在指定干净提交',
        )
        const a = await artifact(dir)
        await verifyAssets(a)
        return a
      }
      const p = await prepare(commit, 'baseline')
      try {
        await verifyAssets(p.artifact)
        return p.artifact
      } finally {
        await p.dispose()
      }
    },
    upload: async (p, commit, id) => {
      // Reconfirm the fixed target immediately before invoking the pinned preparation's Wrangler.
      await cf.authorize()
      const env = {
        ...safeEnv(),
        CLOUDFLARE_API_TOKEN: cf.token,
        CLOUDFLARE_ACCOUNT_ID: cf.account,
        WRANGLER_SEND_METRICS: 'false',
        WRANGLER_HIDE_BANNER: 'true',
      }
      execute(
        p.candidate,
        process.execPath,
        [
          'node_modules/wrangler/bin/wrangler.js',
          'deploy',
          '--no-autoconfig',
          '--tag',
          commit,
          '--message',
          'relay-release:' + id,
          '--var',
          'OWNER_HASH:' + ownerHash(),
        ],
        env,
      )
      return cf.current()
    },
    verify: async (p, actual, commit, id) => {
      await cf.verifyTag(actual, commit, id)
      await verifyAssets(p.artifact)
    },
    verifyRecovered: async (p, actual) => {
      await cf.verifyTag(actual, p.commit, p.id)
      await verifyAssets(p.artifact)
    },
  }
  const guard = new ReleaseGuard(stateRoot, site, provider, g)
  const output =
    action === 'status'
      ? await guard.status()
      : action === 'live'
        ? await guard.current()
        : action === 'break-lock'
          ? await guard.breakLock(v.id)
          : action === 'reconcile'
            ? await guard.reconcile(expectedFrom(v), v.disposition)
            : await guard[action](v.commit, expectedFrom(v))
  console.log(JSON.stringify(output ?? { ok: true }, null, 2))
}
main().catch(e => {
  console.error(JSON.stringify({ error: e.code ?? 'release', message: e.message }))
  process.exitCode = 1
})
