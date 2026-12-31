import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import { fixture } from './wake-fixture.mjs'
import { commandInput, literalStringOptions, run, verifyReceipt } from '../public/relay.mjs'
import { localEntries, commandWrapper, powershellWrapper } from '../tools/windows-entry.mjs'

function command(file, args, env, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const out = [],
      err = []
    child.stdout.on('data', part => out.push(part))
    child.stderr.on('data', part => err.push(part))
    child.stdin.on('error', () => {})
    child.on('error', reject)
    child.on('close', code =>
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8').trim(),
        stderr: Buffer.concat(err).toString('utf8').trim(),
      }),
    )
    child.stdin.end(input)
  })
}

test('UTF-8 envelope, request byte limit and receipt mismatch fail closed', async () => {
  const options = { note: { type: 'string' }, json: { type: 'boolean' } }
  const markdown = '- 第一条\n- 第二条'
  assert.deepEqual(literalStringOptions(['revise', '8', '--note', markdown, '--json'], options), [
    'revise',
    '8',
    '--note=' + markdown,
    '--json',
  ])
  for (const arg of ['--json', '--unknown']) {
    assert.deepEqual(literalStringOptions(['revise', '8', '--note', arg], options), [
      'revise',
      '8',
      '--note',
      arg,
    ])
    let tokenRead = false
    await assert.rejects(
      run(['revise', '8', '--version', '5', '--note', arg], () => {
        tokenRead = true
        throw Error('unexpected token read')
      }),
    )
    assert.equal(tokenRead, false)
  }
  const env = { args: ['revise', '8', '--note', '测试\n"原文"', '--json'], payload: null }
  const decoded = await commandInput(['--pwsh-envelope', '--json'], Readable.from([JSON.stringify(env)]))
  assert.deepEqual(decoded.args, env.args)
  await assert.rejects(
    commandInput(['--pwsh-envelope'], Readable.from([JSON.stringify({ ...env, payload: '{}' })])),
    /--stdin/,
  )
  await assert.rejects(commandInput(['--pwsh-envelope'], Readable.from([Buffer.from([0xff])])), /UTF-8/)
  let sent = 0
  await assert.rejects(
    run(
      [
        'create',
        '--title',
        '大文本',
        '--goal',
        '测试',
        '--constraints',
        '测试',
        '--acceptance',
        '测试',
        '--full-prompt',
        '中'.repeat(24000),
      ],
      () => 'fixture',
      'fixture',
      {
        send: async () => {
          sent++
        },
      },
    ),
    /48 KiB/,
  )
  assert.equal(sent, 0)
  await assert.rejects(
    run(['comment', '8', '--text', 'a', '--text', 'b'], () => 'fixture', 'fixture', {
      send: async () => {
        sent++
      },
    }),
    /重复指定/,
  )
  assert.equal(sent, 0)
  const expected = '首行\r\n第二行 "double" & 末行'
  assert.doesNotThrow(() =>
    verifyReceipt(
      'revise',
      '/tasks/8/revise',
      { version: 5, note: expected },
      { task: { id: 8, version: 6, review: { feedback: expected.replaceAll('\r\n', '\n') } } },
      'same-key',
    ),
  )
  await assert.rejects(
    run(
      ['revise', '8', '--version', '5', '--note', expected, '--key', 'same-key'],
      () => 'fixture',
      'fixture',
      {
        send: async () => {
          sent++
          return { task: { id: 8, version: 6, review: { feedback: '首行' } } }
        },
        write: () => assert.fail('truncated result must not be printed as success'),
      },
    ),
    e =>
      e.code === 'receipt_mismatch' &&
      e.key === 'same-key' &&
      e.taskId === 8 &&
      e.version === 6 &&
      e.fields.includes('note'),
  )
  assert.equal(sent, 1)
})

test(
  'actual PowerShell → generated local wrappers → isolated Worker preserves text and verifies all four identities',
  { skip: process.platform !== 'win32', timeout: 210000 },
  async t => {
    const folder = mkdtempSync(join(tmpdir(), 'relay-ps-test-'))
    // Both directories and all generated credentials are synthetic; no real vault
    // is read. Fetch in each CLI child is restricted to an in-memory test Worker.
    t.after(() => rmSync(folder, { recursive: true, force: true }))
    const f = await fixture()
    t.after(() => f.mf.dispose())
    const local = await f.mf.ready
    const bin = join(folder, '入口 scripts')
    mkdirSync(bin)
    const sandbox = join(folder, 'sandbox')
    const bridge = join(folder, 'bridge.mjs')
    writeFileSync(
      bridge,
      `
const realFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input.url)
  if (url.origin !== 'https://relay.example.invalid' || !url.pathname.startsWith('/api/v1/')) throw Error('test transport forbids non-fixture network')
  const response = await realFetch(${JSON.stringify(local.origin)} + url.pathname + url.search, init)
  if (process.env.RELAY_TEST_CORRUPT === '1' && response.ok && init?.method === 'POST') {
    const result = await response.json()
    if (result.message?.sha256) result.message.sha256 = '0'.repeat(64)
    else if (typeof result.message?.text === 'string') result.message.text = result.message.text.split('\\n')[0]
    return new Response(JSON.stringify(result), { status: response.status, headers: { 'Content-Type':'application/json' } })
  }
  return response
}
`,
      'utf8',
    )
    const env = {
      ...process.env,
      LOCALAPPDATA: sandbox,
      RELAY_ORIGIN: 'https://relay.example.invalid',
      APPDATA: join(folder, 'roaming'),
      NODE_OPTIONS: '--import=' + pathToFileURL(bridge).href,
    }
    // Windows environment names are case-insensitive; ensure one canonical PATH.
    for (const k of Object.keys(env)) if (k.toLowerCase() === 'path' && k !== 'Path') delete env[k]
    env.Path = bin + ';' + (process.env.Path ?? process.env.PATH)
    const source = resolve('.')
    for (const [name, actor] of localEntries) {
      writeFileSync(join(bin, name + '.ps1'), powershellWrapper(process.execPath, source, actor))
      writeFileSync(join(bin, name + '.cmd'), commandWrapper(process.execPath, source, actor))
    }
    // Use the real DPAPI vault routine against a temporary LOCALAPPDATA.
    const seed = await command(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
import { save } from ${JSON.stringify(pathToFileURL(join(source, 'client', 'vault.mjs')).href)}
let raw=''; for await(const x of process.stdin) raw+=x;
for(const [id,key] of Object.entries(JSON.parse(raw))) save(id,key);
`,
      ],
      env,
      JSON.stringify(
        Object.fromEntries(['admin', 'codex', 'agy', 'dot', 'dot-review'].map(id => [id, f.token[id]])),
      ),
    )
    assert.equal(seed.code, 0, seed.stderr)
    const prefix = `$ErrorActionPreference = 'Stop'; $PSNativeCommandArgumentPassing = 'Windows'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $OutputEncoding = [Text.ASCIIEncoding]::new(); `
    const ps = async (script, { shell = 'pwsh.exe', code = 0, corrupt = false } = {}) => {
      const result = await command(
        shell,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-EncodedCommand',
          Buffer.from(prefix + script, 'utf16le').toString('base64'),
        ],
        { ...env, RELAY_TEST_CORRUPT: corrupt ? '1' : '0' },
      )
      assert.equal(
        result.code,
        code,
        JSON.stringify({ stdout: result.stdout.slice(0, 350), stderr: result.stderr.slice(0, 350) }),
      )
      return result
    }
    const invoke = async (script, options) =>
      JSON.parse((await ps(script + '; exit $LASTEXITCODE', options)).stdout)
    const same = (actual, expected) => assert.equal(actual, expected)
    const payload =
      '- 首行：中文 😀 "双引号" \'单引号\' & | < > % ! ^ $ ; ` \\path\n  第二行 - 保留缩进\n末行'
    const setupText = "$note = @'\n" + payload + "\n'@; "
    // Real command discovery must choose the .ps1 wrapper, even beside the .cmd.
    for (const [name, actor] of localEntries) {
      if (!actor) continue
      const who = await invoke(
        `if ((Get-Command ${name}).Source -notlike '*.ps1') { throw 'wrong entry point' }; ${name} whoami --json`,
      )
      assert.equal(who.me.id, actor)
    }
    const created = (
      await invoke(
        `$long = ('A' * 21000) + [Environment]::NewLine + '中文😀'; codex-task create --title '中文测试' --goal '目标' --constraints '边界' --acceptance '验收' --full-prompt $long --json --full`,
      )
    ).task
    same(created.fullPrompt, 'A'.repeat(21000) + '\r\n中文😀')
    same((await f.call('codex', '/tasks/' + created.id)).task.fullPrompt, created.fullPrompt)
    const projectRejected = await ps(
      "$project = @'\nWest\nTown\n'@; " +
        `codex-task.cmd --json edit ${created.id} --version 1 --project $project; exit $LASTEXITCODE`,
      { code: 1 },
    )
    assert.match(projectRejected.stderr, /--stdin \/ --file/)
    same((await f.call('codex', '/tasks/' + created.id)).task.version, 1)
    const claimed = await invoke(`codex-task take ${created.id} --json`)
    assert.equal(claimed.session.bound, false)
    assert.equal(claimed.task.fullPrompt, created.fullPrompt)
    assert.equal(claimed.task.goal, undefined)
    assert.ok(claimed.seq > 0)
    let task = claimed.task
    const compact = await invoke(`codex-task show ${task.id} --json`)
    assert.ok(JSON.stringify(compact).length < 600)
    assert.equal(compact.task.version, task.version)
    const patrol = await invoke('codex-task patrol --json')
    assert.equal(patrol.changes.length, 1)
    assert.deepEqual((await invoke(`codex-task patrol --after ${patrol.cursor} --json`)).changes, [])
    assert.equal((await invoke('codex-task mine --json')).tasks[0].id, task.id)
    task = (
      await invoke(
        setupText +
          `codex-task progress ${task.id} --version ${task.version} --progress 37 --note $note --json --full`,
      )
    ).task
    same(task.note, payload)
    const comment = (
      await invoke(setupText + `@{text=$note} | dot-task comment ${task.id} --stdin --json --full`)
    ).message
    same(comment.text, payload)
    const reply = (
      await invoke(
        setupText +
          `@{text=$note;replyTo=${comment.id}} | ConvertTo-Json -Compress | agy-task comment ${task.id} --stdin --json --full`,
      )
    ).message
    same(reply.text, payload)
    same(reply.replyTo, comment.id)
    const exactRead = await invoke(`dot-task message ${comment.id} --full --json`)
    same(exactRead.message.text, payload)
    const previewPage = await invoke(`dot-task messages ${task.id} --limit 1 --json`)
    same(previewPage.messages[0].id, reply.id)
    same(previewPage.messages[0].text, undefined)
    task = (
      await invoke(
        setupText +
          `codex-task handoff ${task.id} --version ${task.version} --done $note --next $note --context $note --to agy --json --full`,
      )
    ).task
    same(task.handoff.done, payload)
    same(task.handoff.next, payload)
    same(task.handoff.context, payload)
    task = (await invoke(`agy-task take ${task.id} --version ${task.version} --json`)).task
    same(task.handoff.next, payload)
    const file = join(folder, "验收 '文件.json")
    writeFileSync(
      file,
      '\uFEFF' + JSON.stringify({ version: task.version, note: payload, to: 'dot-review' }),
      'utf8',
    )
    task = (await invoke(`agy-task submit ${task.id} --file '${file.replaceAll("'", "''")}' --json --full`))
      .task
    same(task.review.summary, payload)
    // Exact original failure: reviewer uses a here-string as --note, action
    // withdraws the review-only reader immediately. The mutation receipt suffices.
    task = (
      await invoke(
        setupText + `dot-review-task revise ${task.id} --version ${task.version} --note $note --json --full`,
      )
    ).task
    same(task.review.feedback, payload)
    same((await f.call('agy', '/tasks/' + task.id)).task.review.feedback, payload)
    const only = await invoke(`agy-task feedback ${task.id} --round 1 --json`)
    same(only.feedback, payload)
    assert.equal(only.task, undefined)
    const progress = await invoke(
      setupText + `agy-task progress ${task.id} --version ${task.version} --note $note --json`,
    )
    assert.ok(progress.ok && progress.seq && !progress.task.note)
    task = progress.task
    same((await f.call('agy', '/tasks/' + task.id)).task.note, payload)
    same((await invoke(`agy-task feedback ${task.id} --json`)).feedback, payload)
    await assert.rejects(f.call('dot-review', '/tasks/' + task.id), e => e.status === 404)
    const stale = await ps(
      setupText + `agy-task progress ${task.id} --version 1 --note $note --json; exit $LASTEXITCODE`,
      { code: 2 },
    )
    assert.match(stale.stderr, /"code":"stale"/)
    // A response corruption after a committed write is reported distinctly,
    // not blindly retried. Verify Worker persisted exact original.
    const corrupted = await ps(
      setupText + `dot-task comment ${task.id} --text $note --key corrupt-receipt --json; exit $LASTEXITCODE`,
      { code: 1, corrupt: true },
    )
    assert.match(corrupted.stderr, /"code":"receipt_mismatch"/)
    const comments = (await f.call('agy', '/tasks/' + task.id + '/messages')).messages
    same(comments[0].text, payload)
    same(comments.length, 3)
    const oversize = await ps(
      `$oversize='中' * 24000; agy-task edit ${task.id} --version ${task.version} --full-prompt $oversize --json; exit $LASTEXITCODE`,
      { code: 1 },
    )
    assert.match(oversize.stderr, /48 KiB/)
    same((await f.call('agy', '/tasks/' + task.id)).task.version, task.version)
    // The actual admin .cmd uses only this harness's temporary vault and bound Worker.
    const legacyTask = await f.active('agy'),
      pending = (
        await f.call('agy', '/tasks/' + legacyTask.id + '/submit', {
          version: legacyTask.version,
          note: 'old sample',
        })
      ).task
    const board = join(source, 'task-board.cmd').replaceAll("'", "''")
    const plan = await invoke(`& '${board}' migration ${legacyTask.id} --json`)
    const payloadPath = join(folder, 'migration config.json')
    writeFileSync(
      payloadPath,
      JSON.stringify({
        version: plan.version,
        confirm: true,
        expectedRound: plan.expectedRound,
        expectedMessageId: plan.expectedMessageId,
        workflow: { structured: true, experience: { method: 'hands_on', to: 'admin' } },
      }),
    )
    const migrated = await invoke(`& '${board}' migrate ${legacyTask.id} --file '${payloadPath}' --json`)
    same(migrated.task.stage, 'active')
    same(migrated.task.version, pending.version + 1)
    writeFileSync(payloadPath, JSON.stringify({ version: migrated.task.version, confirm: true }))
    const undone = await invoke(`& '${board}' unmigrate ${legacyTask.id} --file '${payloadPath}' --json`)
    same(undone.task.stage, 'review')
    const help = await ps('relay-wake help; exit $LASTEXITCODE')
    assert.match(help.stdout, /session-bind/)
    // Fallback for explicit cmd and non-Windows direct node remains stdin/file.
    const legacyVersion = task.version
    const rejectedLegacy = await ps(
      "$legacyNote = @'\nfirst line\nsecond line\n'@; " +
        `agy-task.cmd progress ${task.id} --version ${legacyVersion} --note $legacyNote --json; exit $LASTEXITCODE`,
      { code: 1 },
    )
    assert.match(rejectedLegacy.stderr, /--stdin \/ --file/)
    same((await f.call('agy', '/tasks/' + task.id)).task.version, legacyVersion)
    const old = await invoke(
      setupText +
        `$OutputEncoding=[Text.UTF8Encoding]::new($false); @{text=$note} | ConvertTo-Json -Compress | dot-task.cmd comment ${task.id} --stdin --json --full`,
    )
    same(old.message.text, payload)
    // Windows PowerShell 5.1 is still supported by ASCII wrapper source.
    const legacyShell = join(
      process.env.SystemRoot,
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    )
    const legacy = await invoke(setupText + `dot-task comment ${task.id} --text $note --json --full`, {
      shell: legacyShell,
    })
    same(legacy.message.text, payload)
    // The exact reviewer operation also succeeds in Windows PowerShell 5.1.
    task = (
      await invoke(
        setupText +
          `agy-task submit ${task.id} --version ${task.version} --note $note --to dot-review --json --full`,
      )
    ).task
    task = (
      await invoke(
        setupText + `dot-review-task revise ${task.id} --version ${task.version} --note $note --json --full`,
        { shell: legacyShell },
      )
    ).task
    same(task.review.feedback, payload)
    same((await f.call('agy', '/tasks/' + task.id)).task.review.feedback, payload)
    const fileArg = "'" + join(folder, '多行 正文.txt').replaceAll("'", "''") + "'"
    writeFileSync(join(folder, '多行 正文.txt'), '\uFEFF' + payload.replaceAll('\n', '\r\n'), 'utf8')
    for (const shell of ['pwsh.exe', 'powershell.exe']) {
      const fileReceipt = await invoke(
        'dot-task comment ' + task.id + ' --text-file ' + fileArg + ' --json',
        { shell },
      )
      const piped = await invoke(setupText + '$note | dot-task comment ' + task.id + ' --text-stdin --json', {
        shell,
      })
      for (const r of [fileReceipt, piped]) {
        const sent = await f.call('dot', '/messages/' + r.message.id)
        same(sent.message.text, payload)
      }
    }
    const badFile = join(folder, '未知字段.json')
    writeFileSync(badFile, JSON.stringify({ text: payload, visibility: 'private' }))
    const refuse = await ps(
      'dot-task comment ' +
        task.id +
        " --file '" +
        badFile.replaceAll("'", "''") +
        "' --json; exit $LASTEXITCODE",
      { code: 1 },
    )
    assert.match(refuse.stderr, /visibility.*comment 允许字段/)
  },
)
