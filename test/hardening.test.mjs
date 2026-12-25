import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { application } from '../dist/http.js'
import { Tasks } from '../dist/tasks.js'
import { remote } from '../dist/mcp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { gitInfo, globFiles, read, readRange, runExec, searchFiles, write } from '../dist/workspace.js'
import { gmail } from '../dist/gmail.js'
import { quickTunnel } from '../dist/tunnel.js'
import { useUpdate } from '../dist/update.js'

test('glob preserves nested matches, partial prefixes and cursors', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'glob-prefix-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const name of ['src', 'src2', 'other']) {
    mkdirSync(join(dir, name, 'lib'), { recursive: true })
    writeFileSync(join(dir, name, 'lib', 'a.ts'), '')
  }
  assert.deepEqual((await globFiles(dir, './src/lib/**/*.ts')).files, ['src/lib/a.ts'])
  const page = await globFiles(dir, 'sr*/**/*.ts', '.', 1)
  assert.equal(page.next_cursor, 'src/lib/a.ts')
  assert.deepEqual((await globFiles(dir, 'sr*/**/*.ts', '.', 1, undefined, page.next_cursor)).files, ['src2/lib/a.ts'])
  assert.deepEqual((await globFiles(dir, 'lib/*.ts', 'src')).files, ['src/lib/a.ts'])
})

test('service rejects invalid GEMINI_LOCAL_PORT values', () => {
  for (const bad of ['abc', '-1', '70000', '12.5']) {
    const res = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', "await import('./dist/service.js')"],
      {
        cwd: process.cwd(),
        env: { ...process.env, GEMINI_LOCAL_PORT: bad },
        encoding: 'utf8',
      },
    )
    assert.notEqual(res.status, 0, bad)
    assert.match(res.stderr, /Invalid GEMINI_LOCAL_PORT/)
  }
})

test('workspace rejects null bytes, invalid diff cursors, and handles NaN limits/timeouts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-harden-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'a.txt'), 'hello\n')
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
  execFileSync('git', ['add', 'a.txt'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })

  await assert.rejects(() => read(dir, 'a\0.txt'), /Restricted path/)

  for (const cursor of ['-1:' + 'a'.repeat(64), ':' + 'a'.repeat(64), '0x1:' + 'a'.repeat(64), '1e2:' + 'a'.repeat(64)]) {
    await assert.rejects(() => gitInfo(dir, 'diff', { cursor }), /Invalid diff cursor/)
  }

  const logRes = await gitInfo(dir, 'log', { limit: Number.NaN })
  assert.match(logRes.output, /init/)

  const execRes = await runExec(dir, process.execPath, ['-e', 'setTimeout(() => console.log("ok"), 50)'], Number.NaN, AbortSignal.timeout(5000))
  assert.equal(execRes.timed_out, false)
  assert.equal(execRes.exit_code, 0)
  assert.equal(execRes.stdout.trim(), 'ok')
})

test('CLI check set ignores flags after -- and rules set rejects conflicting flags', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-harden-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const checkRes = spawnSync(
    process.execPath,
    [join(process.cwd(), 'dist/index.js'), 'check', 'set', '--name', 't', '--', 'echo', '--workspace', dir],
    { cwd: dir, env: { HOME: dir }, encoding: 'utf8' },
  )
  assert.equal(checkRes.status, 1)
  assert.match(checkRes.stderr, /Missing --workspace/)

  const rulesTextConflict = spawnSync(
    process.execPath,
    [join(process.cwd(), 'dist/index.js'), 'rules', 'set', '--text', 'hi', '--clear-text'],
    { cwd: dir, env: { HOME: dir }, encoding: 'utf8' },
  )
  assert.equal(rulesTextConflict.status, 1)
  assert.match(rulesTextConflict.stderr, /Cannot combine --text and --clear-text/)

  const rulesBranchConflict = spawnSync(
    process.execPath,
    [join(process.cwd(), 'dist/index.js'), 'rules', 'set', '--branch', 'main', '--clear-branch'],
    { cwd: dir, env: { HOME: dir }, encoding: 'utf8' },
  )
  assert.equal(rulesBranchConflict.status, 1)
  assert.match(rulesBranchConflict.stderr, /Cannot combine --branch and --clear-branch/)
})

test('tasks.updates with activityLimit 0 preserves after.activity cursor', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tasks-harden-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const tasks = new Tasks(':memory:', undefined, dir)
  const created = await tasks.create(dir, true, 'review', 'check cursor')
  const page = tasks.updates(created.task_id, { activity: 0, messages: 0 }, 32, 0)
  assert.equal(page.next_cursor.activity, 0)
  assert.equal(page.more, true)
})

test('HTTP /approve sets no-store and /authorize enforces rate limiting', async (t) => {
  const app = application('https://example.invalid', 'secret-key', new Tasks(':memory:'))
  const server = createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`

  const approveRes = await fetch(base + '/approve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id: 'missing', key: 'wrong' }),
  })
  assert.equal(approveRes.status, 403)
  assert.equal(approveRes.headers.get('cache-control'), 'no-store')

  const reg = await fetch(base + '/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: ['https://callback.example.invalid/cb'],
      client_name: 'test',
    }),
  })
  assert.equal(reg.status, 201)
  const { client_id } = await reg.json()

  const authUrl = `${base}/authorize?response_type=code&client_id=${encodeURIComponent(client_id)}&redirect_uri=${encodeURIComponent('https://callback.example.invalid/cb')}&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256`
  let rateLimited = false
  for (let i = 0; i < 105; i++) {
    const r = await fetch(authUrl, { redirect: 'manual' })
    if (r.status === 429) {
      rateLimited = true
      break
    }
  }
  assert.equal(rateLimited, true)
})

test('setCheck handles NaN timeout and search/glob reject invalid maxResults', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'round4-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const tasks = new Tasks(':memory:', undefined, dir)
  const check = tasks.setCheck(dir, 'lint', ['echo', 'ok'], Number.NaN)
  assert.equal(check.timeout_secs, 120)
  await assert.rejects(() => globFiles(dir, '*', '.', 0), /maxResults must be at least 1/)
  await assert.rejects(() => searchFiles(dir, 'x', '.', false, 0), /maxResults must be at least 1/)
  await assert.rejects(() => searchFiles(dir, 'x', '.', false, 5, undefined, undefined, -1), /context must be non-negative/)
  await assert.rejects(() => searchFiles(dir, 'x', '.', false, 5, undefined, undefined, Number.NaN), /context must be non-negative/)
  writeFileSync(join(dir, 'r.txt'), 'line1\n')
  await assert.rejects(() => readRange(dir, 'r.txt', 0, 1, AbortSignal.timeout(1000)), /start_line must be at least 1/)
  await assert.rejects(() => readRange(dir, 'r.txt', Number.NaN, 1, AbortSignal.timeout(1000)), /start_line must be at least 1/)
  await assert.rejects(() => readRange(dir, 'r.txt', 1, Number.NaN, AbortSignal.timeout(1000)), /end_line must be at least start_line/)
  await assert.rejects(() => gitInfo(dir, 'diff', { cursor: '0:' + 'a'.repeat(64) + ':extra' }), /Invalid diff cursor/)
})

test('service accepts whitespace GEMINI_LOCAL_PORT as default and quickTunnel calls onExit once on ENOENT', async (t) => {
  const wsRes = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', "await import('./dist/service.js')"],
    {
      cwd: process.cwd(),
      env: { ...process.env, GEMINI_LOCAL_PORT: '   ' },
      encoding: 'utf8',
    },
  )
  assert.equal(wsRes.status, 0, wsRes.stderr)

  const oldPath = process.env.PATH
  const dir = mkdtempSync(join(tmpdir(), 'tunnel-enoent-'))
  t.after(() => {
    process.env.PATH = oldPath
    rmSync(dir, { recursive: true, force: true })
  })
  process.env.PATH = dir
  const controller = new AbortController()
  let exits = 0
  await assert.rejects(
    () => quickTunnel(18787, controller.signal, () => { exits++ }),
    /ENOENT/,
  )
  assert.equal(exits, 1)
})

test('useUpdate skips invalid metadata and oversized streamed release safely', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'update-harden-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const stderrLines = []
  t.mock.method(console, 'error', (...args) => stderrLines.push(args.join(' ')))

  t.mock.method(globalThis, 'fetch', async () =>
    new Response(JSON.stringify({ tag_name: 123, assets: null }), { status: 200 }),
  )
  assert.equal(await useUpdate(dir), false)
  assert.ok(stderrLines.some((line) => line.includes('Invalid release metadata')))

  stderrLines.length = 0
  globalThis.fetch.mock.mockImplementation(async (url) => {
    if (String(url).includes('api.github.com')) {
      return new Response(JSON.stringify({
        tag_name: 'v99.0.0',
        assets: [{ name: 'scv-withgemini-99.0.0.tgz', digest: 'sha256:00' }],
      }), { status: 200 })
    }
    let pushed = 0
    const stream = new ReadableStream({
      pull(controller) {
        if (pushed >= 52) {
          controller.close()
          return
        }
        pushed++
        controller.enqueue(new Uint8Array(1024 * 1024))
      },
    })
    return new Response(stream, { status: 200 })
  })
  assert.equal(await useUpdate(dir), false)
  assert.ok(stderrLines.some((line) => line.includes('Release package too large')))
})

test('remote read_files reads multiple batches in parallel preserving exact order', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-batch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const paths = []
  for (let i = 0; i < 12; i++) {
    const name = `file-${String(i).padStart(2, '0')}.txt`
    writeFileSync(join(dir, name), `content-${i}\n`)
    paths.push(name)
  }
  const tasks = new Tasks(':memory:', undefined, dir)
  const { task_id } = await tasks.create(dir, true, 'review', 'batch read')
  const server = remote(tasks)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '1.0.0' })
  t.after(async () => {
    await client.close()
    await server.close()
  })
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  await client.callTool({ name: 'get_assignment', arguments: {} })
  const res = await client.callTool({
    name: 'read_files',
    arguments: { task_id, paths },
  })
  const data = JSON.parse(res.content[0].text)
  assert.deepEqual(
    data.files.map((f) => f.path),
    paths,
  )
  assert.deepEqual(
    data.files.map((f) => f.content),
    paths.map((_, i) => `content-${i}\n`),
  )
})

test('remote run_command cancels promptly via changeSignal on in-process task_cancel', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-cancel-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const tasks = new Tasks(':memory:', undefined, dir)
  const { task_id } = await tasks.create(dir, true, 'edit', 'cancel speed')
  const server = remote(tasks, { allowShell: true })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '1.0.0' })
  t.after(async () => {
    await client.close()
    await server.close()
  })
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  await client.callTool({ name: 'get_assignment', arguments: {} })
  const runPromise = client.callTool({
    name: 'run_command',
    arguments: { task_id, command: 'sleep 5', timeout_secs: 10 },
  })
  await new Promise((resolve) => setTimeout(resolve, 60))
  const start = performance.now()
  tasks.cancel(task_id)
  const res = await runPromise
  const elapsed = performance.now() - start
  const data = JSON.parse(res.content[0].text)
  assert.equal(data.cancelled, true)
  assert.ok(elapsed < 1000, `expected prompt cancellation, got ${elapsed}ms`)
})

test('workspace blocks directory read/write, symlinks, hardlinks, and restricted files without temp leftovers', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-sec-'))
  const outside = mkdtempSync(join(tmpdir(), 'ws-out-'))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })
  mkdirSync(join(dir, 'sub'))
  writeFileSync(join(outside, 'secret.txt'), 'top-secret')
  writeFileSync(join(dir, '.env'), 'SECRET=1')
  writeFileSync(join(dir, 'id_rsa'), 'KEY')
  writeFileSync(join(dir, 'cert.pem'), 'PEM')
  symlinkSync(join(outside, 'secret.txt'), join(dir, 'sym.txt'))
  linkSync(join(outside, 'secret.txt'), join(dir, 'hard.txt'))
  assert.deepEqual((await globFiles(dir, '**/*.txt')).files, [])
  const scanned = await searchFiles(dir, 'secret')
  assert.equal(scanned.scanned_files, 0)
  assert.equal(scanned.skipped_unreadable, 0)
  assert.deepEqual(scanned.matches, [])

  await assert.rejects(() => read(dir, 'sub'), /Not a regular file/)
  await assert.rejects(() => write(dir, 'sub', 'x'), /Invalid file or size/)
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith('.sub')), [])
  await assert.rejects(() => read(dir, 'sym.txt'), /Restricted entry/)
  await assert.rejects(() => read(dir, 'hard.txt'), /Restricted entry/)
  await assert.rejects(() => read(dir, '.env'), /Restricted path/)
  await assert.rejects(() => read(dir, 'id_rsa'), /Restricted path/)
  await assert.rejects(() => read(dir, 'cert.pem'), /Restricted path/)
  await assert.rejects(() => read(dir, '../secret.txt'), /Restricted path/)
  await assert.rejects(() => read(dir, 'sub/'), /Restricted path/)
})

test('gmail send handles null JSON body on HTTP 200 without TypeError', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gmail-null-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'gmail.json'), JSON.stringify({
    client_id: 'c', client_secret: 's', refresh_token: 'r', to: 'user@example.com',
  }), { mode: 0o600 })
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).includes('oauth2.googleapis.com'))
      return Response.json({ access_token: 'tok' })
    return new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
  const notify = gmail(dir)
  await assert.rejects(() => notify(AbortSignal.timeout(5000)), /Gmail send failed \(200\)/)
})

test('HTTP OAuth revokes authorization code after redirect_uri mismatch', async (t) => {
  const key = 'approval-secret'
  const app = application('https://example.invalid', key, new Tasks(':memory:'))
  const server = createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  const redirect = 'https://callback.example.invalid/cb'
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
  const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'

  const reg = await fetch(base + '/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirect], client_name: 'sec-test' }),
  })
  const { client_id } = await reg.json()
  const auth = await fetch(
    `${base}/authorize?response_type=code&client_id=${encodeURIComponent(client_id)}&redirect_uri=${encodeURIComponent(redirect)}&code_challenge=${challenge}&code_challenge_method=S256`,
  )
  const html = await auth.text()
  const id = html.match(/name="id" value="([^"]+)"/)[1]
  const approve = await fetch(base + '/approve', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id, key }),
  })
  assert.equal(approve.status, 303)
  const code = new URL(approve.headers.get('location')).searchParams.get('code')

  const bad = await fetch(base + '/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', client_id, code, code_verifier: verifier,
      redirect_uri: 'https://other.example.invalid/cb',
    }),
  })
  assert.equal(bad.status, 400)

  const replay = await fetch(base + '/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', client_id, code, code_verifier: verifier,
      redirect_uri: redirect,
    }),
  })
  assert.equal(replay.status, 400)
})
