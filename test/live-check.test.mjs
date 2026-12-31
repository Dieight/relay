import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fixture } from './wake-fixture.mjs'
import { commandWrapper, localEntries } from '../tools/windows-entry.mjs'
import { verifyTextAsset } from '../tools/check-live.mjs'

test('live checker still requires exact published receipt; handles only checkout newline difference', () => {
  const live = Buffer.from('第一行\r\n第二行\r\n'),
    local = Buffer.from('第一行\n第二行\n')
  const digest = b => createHash('sha256').update(b).digest('hex')
  assert.doesNotThrow(() => verifyTextAsset('relay.mjs', live, local, digest(live)))
  assert.doesNotThrow(() => verifyTextAsset('agents.md', live, live))
  assert.throws(() => verifyTextAsset('relay.mjs', live, local), /no release receipt/)
  assert.throws(() => verifyTextAsset('relay.mjs', live, local, digest(local)), /published receipt/)
  assert.throws(
    () => verifyTextAsset('relay.mjs', live, Buffer.from('第一行\n改变\n'), digest(live)),
    /content differs/,
  )
})
function child(file, args, env, input) {
  return new Promise((resolve, reject) => {
    const p = spawn(file, args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const out = [],
      err = []
    p.stdout.on('data', p => out.push(p))
    p.stderr.on('data', p => err.push(p))
    p.stdin.on('error', () => {})
    p.on('error', reject)
    p.on('close', code =>
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      }),
    )
    p.stdin.end(input)
  })
}
test(
  'maintenance handoff exercise runs actual guarded cmd shims with JSON stdin against an isolated Worker',
  { skip: process.platform !== 'win32', timeout: 120000 },
  async t => {
    // Windows runners may expose TEMP through an 8.3 alias. Use the canonical directory throughout.
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'relay-live-cli-fixture-')))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const f = await fixture()
    t.after(() => f.mf.dispose())
    const local = await f.mf.ready
    const bin = join(root, 'commands')
    mkdirSync(bin)
    const sandbox = join(root, 'local'),
      bridge = join(root, 'loopback-only.mjs')
    writeFileSync(
      bridge,
      `
const real=globalThis.fetch
globalThis.fetch=(input,init)=>{
  const u=new URL(typeof input==='string'?input:input.url)
  if(u.origin!=='https://relay.example.invalid'||!u.pathname.startsWith('/api/v1/'))throw Error('fixture denies external network')
  return real(${JSON.stringify(local.origin)}+u.pathname+u.search,init)
}
`,
    )
    const env = {
      ...process.env,
      LOCALAPPDATA: sandbox,
      RELAY_ORIGIN: 'https://relay.example.invalid',
      APPDATA: join(root, 'roaming'),
      USERPROFILE: bin,
      NODE_OPTIONS: '--import=' + pathToFileURL(bridge).href,
    }
    for (const k of Object.keys(env)) if (k.toLowerCase() === 'path' && k !== 'Path') delete env[k]
    env.Path = bin + ';' + (process.env.Path ?? process.env.PATH)
    const source = resolve('.')
    for (const [name, id] of localEntries)
      writeFileSync(join(bin, name + '.cmd'), commandWrapper(process.execPath, source, id))
    const vault = pathToFileURL(join(source, 'client', 'vault.mjs')).href
    const checker = pathToFileURL(join(source, 'tools', 'check-live.mjs')).href
    const seed = await child(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import{save}from${JSON.stringify(vault)};let raw='';for await(const p of process.stdin)raw+=p;for(const[id,key]of Object.entries(JSON.parse(raw)))save(id,key)`,
      ],
      env,
      JSON.stringify(Object.fromEntries(['admin', 'codex', 'agy'].map(id => [id, f.token[id]]))),
    )
    assert.equal(seed.code, 0, seed.stderr)
    // Import does not execute main or contact production. Exercise uses the exact
    // same real cmd.exe transport as the optional live handoff path.
    const result = await child(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import{exercise}from${JSON.stringify(checker)};import{read}from${JSON.stringify(vault)};import{execFileSync}from'node:child_process';import{join}from'node:path';import{realpathSync}from'node:fs';import assert from'node:assert/strict';for(const id of ['codex','agy']){const found=execFileSync('where.exe',[id+'-task.cmd'],{encoding:'utf8',cwd:process.env.USERPROFILE}).trim().split(/\\r?\\n/)[0];assert.equal(realpathSync.native(found).toLowerCase(),realpathSync.native(join(process.env.USERPROFILE,id+'-task.cmd')).toLowerCase());}const result=await exercise(read('admin'));console.log('FIXTURE_RESULT '+JSON.stringify(result))`,
      ],
      env,
    )
    assert.equal(result.code, 0, result.stdout + '\n' + result.stderr)
    const completed = JSON.parse(result.stdout.match(/FIXTURE_RESULT ([^\r\n]+)/)[1])
    const data = await f.call('admin', '/tasks/' + completed.id)
    assert.equal(data.task.stage, 'done')
    assert.equal(data.task.archived, true)
    assert.equal(data.task.version, completed.version)
    assert.equal(data.task.review.feedback, '独立复核双身份、交接说明和执行记录。')
    assert.deepEqual(
      data.events.map(e => e.kind),
      ['archive', 'approve', 'submit', 'claim', 'handoff', 'progress', 'claim', 'create'],
    )
    assert.equal(data.events[4].handoff.next, '核对交接内容并完成验收。')
    assert.equal((await f.call('admin', '/tasks?scope=all&archived=true')).tasks.length, 1)
  },
)
