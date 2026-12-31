import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { localEntries, commandWrapper, powershellWrapper } from './windows-entry.mjs'
const root = mkdtempSync(join(tmpdir(), 'relay-cli-install-proof-'))
const env = { ...process.env, LOCALAPPDATA: join(root, 'local'), APPDATA: join(root, 'roam') }
const bin = join(env.APPDATA, 'npm'),
  base = join(env.LOCALAPPDATA, 'RelayWorkspace', 'Relay', 'client-releases')
mkdirSync(bin, { recursive: true })
const before = 'a'.repeat(40)
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const expectedOld = {}
for (const [name, actor] of localEntries) {
  const p = join(bin, name + '.cmd'),
    data = commandWrapper(process.execPath, join(base, before), actor, true)
  writeFileSync(p, data)
  expectedOld[p] = data
}
const install = (args = [], allowFailure = false) => {
  try {
    return execFileSync(process.execPath, ['tools/install-wake.mjs', ...args], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (e) {
    if (!allowFailure) throw e
    return String(e.stdout) + '\n' + String(e.stderr)
  }
}
const digest = b => createHash('sha256').update(b).digest('hex')
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const assertOld = () => {
  for (const [name] of localEntries) {
    const p = join(bin, name + '.cmd')
    assert.equal(readFileSync(p, 'utf8'), expectedOld[p])
    assert.equal(existsSync(join(bin, name + '.ps1')), false)
  }
  assert.equal(readdirSync(bin).filter(name => name.endsWith('.tmp')).length, 0)
}
const quote = value => "'" + value.replaceAll("'", "''") + "'"
try {
  console.log(install(['--check']).trim())
  // A real Windows handle allows reads of the third entry but denies rename.
  // The first two entries have already changed when the failure occurs.
  const locked = join(bin, 'agy-task.cmd'),
    ready = join(root, 'lock-ready'),
    release = join(root, 'lock-release')
  const hold =
    "$ErrorActionPreference='Stop'; $f=[IO.File]::Open(" +
    quote(locked) +
    ',[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read); try { [IO.File]::WriteAllText(' +
    quote(ready) +
    ",'ready'); $deadline=[DateTime]::UtcNow.AddSeconds(45); while (!(Test-Path -LiteralPath " +
    quote(release) +
    ') -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 50 } } finally { $f.Dispose() }'
  const holder = spawn(
    shell,
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(hold, 'utf16le').toString('base64')],
    { env, windowsHide: true, stdio: 'ignore' },
  )
  try {
    const deadline = Date.now() + 8000
    while (!existsSync(ready) && Date.now() < deadline) sleep(30)
    assert.ok(existsSync(ready), 'fixture did not acquire Windows file lock')
    const failed = install([], true)
    assert.match(failed, /自动回滚结果/)
    assert.match(failed, /已恢复安装前入口/)
    const report = JSON.parse(failed.match(/自动回滚结果：([^\r\n]+)/)[1])
    assert.deepEqual(new Set(report.restored), new Set(['codex-task.cmd', 'codex-task.ps1']))
    assert.equal(report.old.length, 8)
    assert.deepEqual(report.conflicts, [])
    assert.deepEqual(report.failed, [])
    assertOld()
  } finally {
    writeFileSync(release, 'release')
    const until = Date.now() + 7000
    while (Date.now() < until) {
      try {
        execFileSync(
          shell,
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            '$f=[IO.File]::Open(' +
              quote(locked) +
              ',[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None); $f.Dispose()',
          ],
          { stdio: 'ignore', timeout: 3000 },
        )
        break
      } catch {
        sleep(50)
      }
    }
    // Holder exits itself on the release signal.
    holder.unref()
  }
  console.log(install().trim())
  const dest = join(base, revision)
  const backups = readdirSync(dest)
    .filter(s => s.startsWith('entry-backup-'))
    .sort()
  assert.equal(backups.length, 2)
  const backupPath = join(dest, backups.at(-1))
  const backup = JSON.parse(readFileSync(backupPath, 'utf8'))
  assert.equal(backup.entries.length, 10)
  for (const e of backup.entries) {
    assert.equal(e.existed, Object.hasOwn(expectedOld, e.path))
    assert.equal(e.previous, expectedOld[e.path] ?? '')
    assert.equal(readFileSync(e.path, 'utf8'), e.data)
  }
  for (const [name, actor] of localEntries) {
    assert.equal(
      readFileSync(join(bin, name + '.cmd'), 'utf8'),
      commandWrapper(process.execPath, dest, actor),
    )
    assert.equal(
      readFileSync(join(bin, name + '.ps1'), 'utf8'),
      powershellWrapper(process.execPath, dest, actor),
    )
    // No vault read: --help exits without credentials, but through real installed entry.
    const path = join(bin, name + '.ps1').replaceAll("'", "''")
    const output = execFileSync(
      shell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); & '" +
          path +
          "' help; exit $LASTEXITCODE",
      ],
      { env, encoding: 'utf8' },
    )
    assert.match(output, /Relay/)
  }
  for (const p of [
    'public/relay.mjs',
    'client/local.mjs',
    'client/config.mjs',
    'client/current-session.mjs',
    'client/notices.mjs',
    'client/vault.mjs',
    'client/wake.mjs',
    'client/wake-model.mjs',
    'client/wake-sessions.mjs',
    'client/wake-receiver.mjs',
  ]) {
    assert.equal(
      digest(readFileSync(join(dest, p))),
      digest(execFileSync('git', ['cat-file', 'blob', revision + ':' + p])),
    )
  }
  console.log(install(['--check']).trim())
  // An unmanaged file blocks the coordinated change and does not alter other entries.
  const bad = join(bin, 'dot-task.ps1'),
    good = readFileSync(bad, 'utf8')
  writeFileSync(bad, '# unmanaged test file')
  assert.match(install(['--check'], true), /已有非受管命令/)
  for (const e of backup.entries) if (e.path !== bad) assert.equal(readFileSync(e.path, 'utf8'), e.data)
  // Explicit recovery classifies and restores only matching candidate bytes.
  // The externally modified script remains unchanged and has a clear blocker.
  const partial = install(['--restore-entries', backupPath], true)
  const partialReport = JSON.parse(partial.match(/入口恢复结果：([^\r\n]+)/)[1])
  assert.equal(partialReport.restored.length, 9)
  assert.deepEqual(partialReport.conflicts, ['dot-task.ps1'])
  assert.equal(readFileSync(bad, 'utf8'), '# unmanaged test file')
  for (const e of backup.entries)
    if (e.path !== bad) {
      assert.equal(existsSync(e.path), e.existed)
      if (e.existed) assert.equal(readFileSync(e.path, 'utf8'), e.previous)
    }
  // Simulate operator resolving the external edit; repeat safely.
  writeFileSync(bad, good)
  const restored = install(['--restore-entries', backupPath])
  const restoredReport = JSON.parse(restored.match(/入口恢复结果：([^\r\n]+)/)[1])
  assert.deepEqual(restoredReport.restored, ['dot-task.ps1'])
  assert.equal(restoredReport.old.length, 9)
  assertOld()
  const again = JSON.parse(install(['--restore-entries', backupPath]).match(/入口恢复结果：([^\r\n]+)/)[1])
  assert.equal(again.old.length, 10)
  assert.deepEqual(again.restored, [])
  console.log(
    'PASS actual Windows locked third entry: automatic rollback 2 changed/8 old/no temp; 10 managed wrappers; 9 pinned blobs; 5 actual PS5.1 helps; explicit restore preserves external edit, restores 9 others, repeat is idempotent.',
  )
} finally {
  assert.ok(resolve(root).startsWith(resolve(tmpdir()) + '\\'))
  assert.ok(root.includes('relay-cli-install-proof-'))
  rmSync(root, { recursive: true, force: true })
}
