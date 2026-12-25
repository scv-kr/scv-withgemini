import { createServer as createTcpServer, connect as dial } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  readdirSync,
  renameSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Tasks } from '../dist/tasks.js'
import { application } from '../dist/http.js'
import { developer, remote } from '../dist/mcp.js'
import { checkContract } from './contract.mjs'

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
async function connect(t, server) {
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '1' })
  await server.connect(b)
  await client.connect(a)
  t.after(() => client.close())
  return async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args })
    if (r.isError) throw Error(r.content[0].text)
    return r.structuredContent
  }
}
test(
  'stdio contract with fake tunnel and isolated home',
  { timeout: 8000 },
  async (t) => {
    const dir = scratch(t)
    writeFileSync(
      join(dir, 'cloudflared'),
      '#!/bin/sh\necho https://demo.trycloudflare.com >&2\nexec /bin/sleep 10\n',
      { mode: 0o700 },
    )
    const workspace = join(dir, 'project')
    mkdirSync(workspace)
    const child = spawn(process.execPath, [join(process.cwd(), 'dist/index.js')], {
      cwd: workspace,
      env: { SCV_AUTO_UPDATE: '0', HOME: dir, PATH: dir, GEMINI_LOCAL_PORT: '0' },
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    t.after(() => child.kill())
    await checkContract(child, workspace)
    const connection = JSON.parse(
      readFileSync(join(dir, '.scv-withgemini/connection.json')),
    )
    assert.equal(connection.url, 'https://demo.trycloudflare.com/mcp')
    const exit = once(child, 'exit')
    child.stdin.end()
    assert.equal((await exit)[0], 0)
  },
)
test('claim, review restrictions, updates, completion, session and cancellation', async (t) => {
  const dir = scratch(t)
  const db = join(dir, 'work.sqlite')
  const tasks = new Tasks(db)
  const dev = await connect(t, developer(tasks))
  const agent = await connect(t, remote(tasks))
  const base = { assistant: 'gemini-agent', workspace: dir }
  const { task_id } = await dev('task_create', {
    ...base,
    kind: 'review',
    workspace_exact: true,
    instructions: 'review',
  })
  assert.equal((await agent('get_assignment')).task.id, task_id)
  await assert.rejects(
    agent('write_file', { task_id, path: 'file', content: 'x' }),
    /Read only/,
  )
  await assert.rejects(dev('session', { action: 'close', id: task_id }))
  await dev('task_send', { id: task_id, text: 'note' })
  const reply = await agent('post_message', { task_id, text: 'working' })
  assert.equal(reply.owner_updates[0].text, 'note')
  const { next_cursor } = await dev('task_get', { id: task_id })
  await agent('submit_result', { task_id, summary: 'done' })
  const done = await dev('task_get', { id: task_id, after: next_cursor })
  assert.equal(done.result.summary, 'done')
  assert.equal(done.messages.length, 0)
  assert.equal(new Tasks(db).get(task_id).state, 'completed')
  const session = await dev('session', { ...base, action: 'open' })
  const id = session.task_id
  await agent('get_assignment')
  symlinkSync('/tmp', join(dir, 'outside'))
  for (const path of ['../x', 'outside/x', '.git/config', '.env']) {
    await assert.rejects(
      agent('write_file', { task_id: id, path, content: 'bad' }),
      /Restricted/,
    )
  }
  await agent('write_file', {
    task_id: id,
    path: 'src/example',
    content: 'abc',
  })
  await agent('edit_file', {
    task_id: id,
    path: 'src/example',
    old: 'b',
    new: 'd',
  })
  assert.equal(readFileSync(join(dir, 'src/example'), 'utf8'), 'adc')
  await dev('session', { action: 'close', id })
  await assert.rejects(agent('list_dir', { task_id: id }), /not claimed/)
})
test('clone from local origin, wake race never reopens cancellation', async (t) => {
  const dir = scratch(t)
  const git = (...args) =>
    execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('init')
  git(
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--allow-empty',
    '-m',
    'test',
  )
  git('remote', 'add', 'origin', dir)
  let deliver
  const tasks = new Tasks(
    ':memory:',
    () =>
      new Promise((r) => {
        deliver = r
      }),
  )
  const { task } = await tasks.create(dir, false, 'edit', 'test')
  assert.notEqual(task.workspace, dir)
  tasks.cancel(task.id)
  deliver()
  await new Promise(setImmediate)
  assert.equal(tasks.get(task.id).state, 'cancelled')
})
test('HTTP OAuth PKCE and authenticated JSON MCP', async (t) => {
  const app = application(
    'https://demo.trycloudflare.com',
    'test-only',
    new Tasks(':memory:'),
  )
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const send = (path, options) =>
    fetch('http://127.0.0.1:' + server.address().port + path, {
      redirect: 'manual',
      ...options,
    })
  const post = (path, data, headers = {}) =>
    send(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(data),
    })
  assert.equal((await post('/mcp', {})).status, 401)
  assert.equal(
    (await send('/.well-known/oauth-protected-resource/mcp')).status,
    200,
  )
  const redirect_uri = 'https://example.invalid/callback'
  const { client_id } = await (
    await post('/register', {
      redirect_uris: [redirect_uri],
      token_endpoint_auth_method: 'none',
    })
  ).json()
  assert.ok(client_id)
  const code_verifier = 'a'.repeat(64)
  const code_challenge = createHash('sha256')
    .update(code_verifier)
    .digest('base64url')
  const auth = await send(
    '/authorize?' +
      new URLSearchParams({
        client_id,
        redirect_uri,
        response_type: 'code',
        code_challenge,
        code_challenge_method: 'S256',
      }),
  )
  const id = (await auth.text()).match(/name="id" value="([^"]+)"/)?.[1]
  assert.ok(id)
  const form = (path, data) =>
    send(path, { method: 'POST', body: new URLSearchParams(data) })
  assert.equal((await form('/approve', { id, key: 'wrong' })).status, 403)
  const approval = await form('/approve', { id, key: 'test-only' })
  const code = new URL(approval.headers.get('location')).searchParams.get(
    'code',
  )
  const data = {
    client_id,
    redirect_uri,
    code,
    code_verifier,
    grant_type: 'authorization_code',
  }
  const token = await (await form('/token', data)).json()
  assert.ok(token.access_token, JSON.stringify(token))
  assert.equal((await form('/token', data)).status, 400)
  const refresh = {
    client_id,
    refresh_token: token.refresh_token,
    grant_type: 'refresh_token',
  }
  const rotated = await (await form('/token', refresh)).json()
  assert.ok(
    rotated.refresh_token && rotated.refresh_token !== token.refresh_token,
  )
  assert.equal((await form('/token', refresh)).status, 400)
  const call = await post(
    '/mcp',
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    {
      Authorization: 'Bearer ' + token.access_token,
      Accept: 'application/json, text/event-stream',
    },
  )
  const names = (await call.json()).result.tools.map((t) => t.name)
  assert.ok(names.includes('get_assignment') && !names.includes('task_create'))
})

test('HTTP server serves public branding pages at /, /privacy, and /terms only when enabled', async (t) => {
  const disabledApp = application('https://fixed.example.com', 'k', new Tasks(':memory:'))
  const disabledServer = disabledApp.listen(0, '127.0.0.1')
  await once(disabledServer, 'listening')
  t.after(() => disabledServer.close())
  const disabledBase = 'http://127.0.0.1:' + disabledServer.address().port
  assert.equal((await fetch(disabledBase + '/privacy')).status, 404)

  const app = application('https://fixed.example.com', 'k', new Tasks(':memory:'), undefined, { branding: true })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port
  const home = await fetch(base + '/')
  assert.equal(home.status, 200)
  assert.match(home.headers.get('content-type') ?? '', /text\/html/)
  const homeBody = await home.text()
  assert.match(homeBody, /href="\/privacy"/)
  assert.match(homeBody, /href="\/terms"/)

  const privacy = await fetch(base + '/privacy')
  assert.equal(privacy.status, 200)
  assert.match(await privacy.text(), /gmail\.send/)

  const terms = await fetch(base + '/terms')
  assert.equal(terms.status, 200)
  assert.match(await terms.text(), /Terms of Service/)
})
test(
  'fixed public origin skips cloudflared and persists OAuth state across restarts',
  { timeout: 8000 },
  async (t) => {
    const dir = scratch(t)
    const emptyBin = join(dir, 'empty-bin')
    mkdirSync(emptyBin)
    const workspace = join(dir, 'project')
    mkdirSync(workspace)
    const child = spawn(process.execPath, [join(process.cwd(), 'dist/index.js')], {
      cwd: workspace,
      env: {
        SCV_AUTO_UPDATE: '0', HOME: dir,
        PATH: emptyBin,
        GEMINI_LOCAL_PORT: '0',
        GEMINI_PUBLIC_ORIGIN: 'https://fixed.example.com/',
      },
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    t.after(() => child.kill())
    await checkContract(child, workspace)
    const connection = JSON.parse(
      readFileSync(join(dir, '.scv-withgemini/connection.json')),
    )
    assert.equal(connection.url, 'https://fixed.example.com/mcp')
    const exit = once(child, 'exit')
    child.stdin.end()
    assert.equal((await exit)[0], 0)

    const bad = spawn(process.execPath, ['dist/index.js'], {
      env: {
        SCV_AUTO_UPDATE: '0', HOME: dir,
        PATH: emptyBin,
        GEMINI_LOCAL_PORT: '0',
        GEMINI_PUBLIC_ORIGIN: 'http://insecure.example.com',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    t.after(() => bad.kill())
    const [badCode] = await once(bad, 'exit')
    assert.notEqual(badCode, 0)

    const oauthFile = join(dir, 'oauth.json')
    const origin = 'https://fixed.example.com'
    const startApp = async (originUrl, key) => {
      const app = application(originUrl, key, new Tasks(':memory:'), oauthFile)
      const server = app.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const base = 'http://127.0.0.1:' + server.address().port
      return {
        close: () => new Promise((r) => server.close(r)),
        send: (path, options) =>
          fetch(base + path, { redirect: 'manual', ...options }),
        post: (path, data, headers = {}) =>
          fetch(base + path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify(data),
          }),
        form: (path, data) =>
          fetch(base + path, {
            method: 'POST',
            redirect: 'manual',
            body: new URLSearchParams(data),
          }),
      }
    }

    const first = await startApp(origin, 'key-1')
    t.after(() => first.close())
    const redirect_uri = 'https://example.invalid/callback'
    const { client_id } = await (
      await first.post('/register', {
        redirect_uris: [redirect_uri],
        token_endpoint_auth_method: 'none',
      })
    ).json()
    const code_verifier = 'b'.repeat(64)
    const code_challenge = createHash('sha256')
      .update(code_verifier)
      .digest('base64url')
    const auth = await first.send(
      '/authorize?' +
        new URLSearchParams({
          client_id,
          redirect_uri,
          response_type: 'code',
          code_challenge,
          code_challenge_method: 'S256',
          resource: origin + '/mcp',
        }),
    )
    const id = (await auth.text()).match(/name="id" value="([^"]+)"/)?.[1]
    const approval = await first.form('/approve', { id, key: 'key-1' })
    const code = new URL(approval.headers.get('location')).searchParams.get(
      'code',
    )
    const token = await (
      await first.form('/token', {
        client_id,
        redirect_uri,
        code,
        code_verifier,
        grant_type: 'authorization_code',
      })
    ).json()
    await first.close()
    assert.equal(statSync(oauthFile).mode & 0o777, 0o600)

    const second = await startApp(origin, 'key-2')
    t.after(() => second.close())
    const call = await second.post(
      '/mcp',
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      {
        Authorization: 'Bearer ' + token.access_token,
        Accept: 'application/json, text/event-stream',
      },
    )
    assert.equal(call.status, 200)
    const rotated = await (
      await second.form('/token', {
        client_id,
        refresh_token: token.refresh_token,
        grant_type: 'refresh_token',
      })
    ).json()
    assert.ok(rotated.access_token && rotated.refresh_token)
    const call2 = await second.post(
      '/mcp',
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      {
        Authorization: 'Bearer ' + rotated.access_token,
        Accept: 'application/json, text/event-stream',
      },
    )
    assert.equal(call2.status, 200)
    await second.close()

    const other = await startApp('https://other.example.com', 'key-3')
    t.after(() => other.close())
    const rejected = await other.post(
      '/mcp',
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      {
        Authorization: 'Bearer ' + rotated.access_token,
        Accept: 'application/json, text/event-stream',
      },
    )
    assert.equal(rejected.status, 401)
  },
)

test('stdio clients share the same service and reject different permissions', { timeout: 12000 }, async (t) => {
  const home = scratch(t)
  const config = join(home, '.scv-withgemini/connection.json')
  const start = (shell = '0') => {
    const child = spawn(process.execPath, ['dist/index.js'], {
      env: { SCV_AUTO_UPDATE: '0', HOME: home, GEMINI_LOCAL_PORT: '0', GEMINI_ALLOW_SHELL: shell,
        GEMINI_PUBLIC_ORIGIN: 'https://fixed.example.com' },
    })
    t.after(() => child.kill())
    return child
  }
  const close = async child => {
    const exit = once(child, 'exit')
    child.stdin.end()
    assert.equal((await exit)[0], 0)
  }
  const first = start()
  await checkContract(first)
  const original = readFileSync(config, 'utf8')
  const second = start()
  await checkContract(second)
  assert.ok(readFileSync(config, 'utf8') === original)
  const mismatch = start('1')
  const exit = once(mismatch, 'exit')
  mismatch.stdin.end()
  assert.notEqual((await exit)[0], 0)
  await close(first)
  assert.ok(readFileSync(config, 'utf8') === original)
  await close(second)
  assert.throws(() => statSync(config), { code: 'ENOENT' })
})

test('contended SQLite writes yield and append exactly once', async t => {
  const dir = scratch(t)
  const file = join(dir, 'tasks.sqlite')
  const tasks = new Tasks(file)
  const id = (await tasks.create(dir, true, 'review', 'lock')).task_id
  await tasks.claim()
  const call = await connect(t, developer(tasks))
  const blocker = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite'
    const db = new DatabaseSync(process.argv[1])
    db.exec('BEGIN IMMEDIATE')
    console.log('locked')
    setTimeout(() => db.exec('ROLLBACK'), 600)
  `, file])
  t.after(() => blocker.kill())
  await once(blocker.stdout, 'data')
  const sending = call('task_send', { id, text: 'exactly once' })
  const first = await Promise.race([
    sending.then(() => 'write'),
    new Promise(resolve => setTimeout(() => resolve('timer'), 50)),
  ])
  assert.equal((await sending).seq, 1)
  assert.equal(first, 'timer')
  assert.deepEqual(tasks.get(id).messages.map(m => m.text), ['exactly once'])
})

test('two project CLIs isolate tasks and rules while Gemini claims one queue', { timeout: 15000 }, async t => {
  const home = scratch(t)
  const a = join(home, 'alpha')
  const b = join(home, 'alpha-other')
  const sub = join(a, 'sub')
  mkdirSync(sub, { recursive: true })
  mkdirSync(b)
  execFileSync('git', ['init', '-q'], { cwd: a })
  const bin = join(process.cwd(), 'dist/index.js')
  const env = { SCV_AUTO_UPDATE: '0', HOME: home, PATH: '/usr/bin:/bin', GEMINI_LOCAL_PORT: '0', GEMINI_PUBLIC_ORIGIN: 'https://example.invalid' }
  const cli = (cwd, ...args) => execFileSync(process.execPath, [bin, ...args], { cwd, env, encoding: 'utf8' })
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
  async function open(cwd) {
    const client = new Client({name: 'project', version: '1'})
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin], cwd, env, stderr: 'pipe' }))
    t.after(() => client.close())
    return async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args })
      if (r.isError) throw Error(r.content[0].text)
      return r.structuredContent
    }
  }
  const [left, right] = await Promise.all([open(sub), open(b)])
  const create = (call, workspace) => call('task_create', {
    assistant: 'gemini-agent', workspace, workspace_exact: true, kind: 'review', instructions: workspace,
  })
  const first = await create(left, a)
  const second = await create(right, b)
  const id = first.task_id
  assert.deepEqual((await left('task_list')).tasks.map(x => x.id), [id])
  assert.deepEqual((await right('task_list', {summary:true})).tasks.map(x => x.id), [second.task_id])
  for (const [name, args] of [
    ['task_get', { id }], ['task_get', { id, updates_only: true }],
    ['task_cancel', { id }], ['task_wake', { id }], ['task_send', { id, text: 'no' }],
    ['session', { action: 'close', id }],
  ]) await assert.rejects(right(name, args), /Unknown task/)
  await assert.rejects(create(right, a), /project/)
  assert.match(cli(a, 'task', 'list'), new RegExp(id))
  assert.doesNotMatch(cli(b, 'task', 'list'), new RegExp(id))
  assert.throws(() => cli(b, 'check', 'list', '--workspace', a), /another project/)
  cli(a, 'rules', 'set', '--text', 'A', '--branch', 'alpha')
  cli(b, 'rules', 'set', '--text', 'B')
  assert.deepEqual(JSON.parse(cli(sub, 'rules', 'show')), {text:'A', branch:'alpha'})
  assert.deepEqual(JSON.parse(cli(b, 'rules', 'show')), {text:'B', branch:null})
  const queue = new Tasks(join(home, '.scv-withgemini', 'tasks.sqlite'))
  const agent = await connect(t, remote(queue))
  assert.equal((await agent('get_assignment')).rules.text, 'A')
  assert.equal((await agent('get_assignment')).task.id, id)
  await assert.rejects(right('task_send', {id, text:'no'}), /Unknown task/)
  await left('task_cancel', {id})
  const next = await agent('get_assignment')
  assert.equal(next.task.id, second.task_id)
  assert.equal(next.rules.text, 'B')
  const result = await agent('submit_result', { task_id: second.task_id, summary: 'done' })
  assert.equal(result.branch_warning, undefined)
  assert.equal((await right('task_get', { id: second.task_id })).state, 'completed')
  await assert.rejects(left('task_get', { id: second.task_id }), /Unknown task/)
})

test('v1 project backfill preserves history and keeps global rules dormant', async t => {
  const home = scratch(t)
  const file = join(home, 'tasks.sqlite')
  const a = join(home, 'a')
  const b = join(home, 'b')
  const sub = join(a, 'sub')
  const managed = join(b, '.scv-withgemini', 'gemini-agent')
  mkdirSync(sub, { recursive: true })
  mkdirSync(managed, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: a })
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE tasks(id TEXT PRIMARY KEY,data TEXT NOT NULL,state TEXT NOT NULL,summary TEXT);
    CREATE TABLE rules(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    INSERT INTO rules VALUES('text','legacy');
    CREATE TABLE task_activity(task TEXT, end_byte INTEGER, line TEXT);
    CREATE TABLE task_messages(task TEXT, seq INTEGER, data TEXT);
    PRAGMA user_version=1;
  `)
  for (const [id, workspace] of [['first', sub], ['second', managed]]) {
    const job = { id, workspace, state: 'created', instructions: id }
    db.prepare('INSERT INTO tasks VALUES (?,?,?,?)').run(id, JSON.stringify(job), job.state, JSON.stringify(job))
  }
  const [left, right] = await Promise.all([Tasks.open(file, a), Tasks.open(file, b)])
  assert.deepEqual(left.list().map(t => t.id), ['first'])
  assert.deepEqual(right.list().map(t => t.id), ['second'])
  assert.throws(() => right.status('first'), /Unknown task/)
  assert.equal(left.getRules().text, null)
  assert.equal(right.getRules().text, null)
  left.setRules({text:'new'})
  assert.equal(right.getRules().text, null)
  assert.equal(db.prepare('SELECT value FROM rules').get().value, 'legacy')
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  db.close()
})

test('queue rebuild puts accepted work first and preserves FIFO among waiting jobs', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const ids = []
  for (const text of ['first', 'second', 'third', 'fourth'])
    ids.push((await tasks.create(dir, true, 'review', text)).task_id)
  const positions = () => tasks.list('active', 0, true).map(job => job.queue_position)
  assert.deepEqual(positions(), [1, 2, 3, 4])
  const third = tasks.info(ids[2])
  third.state = 'accepted'
  tasks.save(third, 'accepted')
  assert.deepEqual(positions(), [2, 3, 1, 4])
  tasks.cancel(ids[2])
  assert.deepEqual(positions(), [1, 2, 3])
  assert.equal(tasks.updates(ids[0]).task.waiting_reason, 'awaiting_claim')
})

test('queue metrics expose position without other project details and warn after 15 minutes', async t => {
  const dir = scratch(t)
  const file = join(dir, 'tasks.sqlite')
  const a = join(dir, 'alpha')
  const b = join(dir, 'beta')
  mkdirSync(a)
  mkdirSync(b)
  const left = await Tasks.open(file, a)
  const right = await Tasks.open(file, b)
  const first = await left.create(a, true, 'review', 'private')
  const second = await right.create(b, true, 'review', 'later')
  const queue = new Tasks(file)
  assert.equal(queue.updates(second.task_id).task.waiting_reason, 'queued')
  assert.equal(right.updates(second.task_id).task.waiting_reason, 'queued')
  await queue.claim()
  assert.equal(queue.updates(second.task_id).task.waiting_reason, 'assistant_busy')
  const at = Date.parse(left.info(first.task_id).updated_at)
  const clock = t.mock.method(Date, 'now', () => at + 899999)
  assert.equal(left.updates(first.task_id).task.stalled, false)
  clock.mock.mockImplementation(() => at + 900000)
  assert.equal(left.list('active', 1, true)[0].stalled, true)
  const page = right.updates(second.task_id)
  assert.equal(page.task.queue_position, 2)
  assert.equal(page.task.waiting_reason, 'assistant_busy')
  assert.ok(page.task.waiting_secs >= 0)
  assert.ok(!JSON.stringify(page).includes(first.task_id))
  assert.ok(!JSON.stringify(page).includes(a))
  assert.equal(left.info(first.task_id).state, 'accepted')
  left.cancel(first.task_id)
  assert.equal(right.list()[0].queue_position, 1)
})

test('project move restores accepted work, rules and checks without merging existing projects', async t => {
  const home = scratch(t)
  const old = join(home,'before')
  const current = join(home,'after')
  const conflict = join(home,'conflict')
  mkdirSync(old)
  mkdirSync(conflict)
  const bin = join(process.cwd(), 'dist/index.js')
  const cli = (cwd, ...args) => execFileSync(process.execPath,[bin,...args],{
    cwd, encoding:'utf8', env:{SCV_AUTO_UPDATE:'0',HOME:home,PATH:'/usr/bin:/bin'},stdio:'pipe',
  })
  cli(old,'rules','set','--text','keep')
  cli(old,'check','set','--workspace',old,'--name','test','--','echo','ok')
  const file = join(home,'.scv-withgemini/tasks.sqlite')
  const tasks = await Tasks.open(file,old)
  const id = (await tasks.create(old,true,'edit','move')).task_id
  const queue = new Tasks(file)
  await queue.claim()
  cli(conflict,'rules','set','--text','existing')
  assert.throws(() => cli(conflict,'project','move','--from',old), /exists/)
  renameSync(old,current)
  assert.throws(() => cli(conflict,'project','move','--from',old), /conflict/i)
  const moved = JSON.parse(cli(current,'project','move','--from',old))
  assert.equal(moved.tasks,1)
  assert.equal(JSON.parse(cli(current,'rules','show')).text,'keep')
  const resumed = await queue.claim()
  assert.equal(resumed.task.workspace,current)
  assert.equal(resumed.task.id,id)
  assert.deepEqual(resumed.checks,['test'])
  assert.equal(resumed.rules.text,'keep')
  assert.equal(JSON.parse(cli(current,'task','cancel',id)).state,'cancelled')
  assert.throws(() => tasks.get(id), /Unknown task/)
})

test('successful remote reads clear idle warnings without adding history', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const {task_id} = await tasks.create(dir, true, 'review', 'inspect')
  const agent = await connect(t, remote(tasks))
  await agent('get_assignment')
  const job = tasks.get(task_id)
  const later = Date.parse(job.updated_at) + 910000
  t.mock.method(Date, 'now', () => later)
  assert.equal(tasks.updates(task_id).task.stalled, true)
  await agent('list_dir', {task_id})
  assert.equal(tasks.updates(task_id).task.stalled, false)
  assert.deepEqual(tasks.get(task_id).activity, job.activity)
})

test('moving a project keeps nested repository checks with their own project', async t => {
  const dir = scratch(t)
  const file = join(dir, 'tasks.sqlite')
  const old = join(dir, 'before')
  const target = join(dir, 'after')
  const sub = join(old, 'sub')
  for (const path of [old, sub]) {
    mkdirSync(path)
    execFileSync('git', ['init', '-q'], { cwd: path })
  }
  const parent = await Tasks.open(file, old)
  const nested = await Tasks.open(file, sub)
  parent.setCheck(old, 'parent', ['echo'])
  nested.setCheck(sub, 'nested', ['echo'])
  nested.setRules({text:'nested'})
  renameSync(old, target)
  const moved = await Tasks.open(file, target)
  assert.equal((await moved.moveProject(old)).checks, 1)
  assert.equal(nested.listChecks(sub)[0].name, 'nested')
  const child = await Tasks.open(file, join(target,'sub'))
  assert.equal((await child.moveProject(sub)).checks, 1)
  assert.equal(child.getRules().text, 'nested')
})

test(
  'server exits when stdin resets without EOF',
  { timeout: 5000 },
  async (t) => {
    const dir = scratch(t)
    const server = createTcpServer()
    t.after(() => server.close())
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const client = dial(server.address().port, '127.0.0.1')
    t.after(() => client.destroy())
    const [stdin] = await once(server, 'connection')
    const child = spawn(process.execPath, ['dist/index.js'], {
      env: {
        SCV_AUTO_UPDATE: '0', HOME: dir,
        GEMINI_LOCAL_PORT: '0',
        GEMINI_PUBLIC_ORIGIN: 'https://duet.example.com',
      },
      stdio: [stdin, 'ignore', 'pipe'],
    })
    stdin.destroy()
    t.after(() => child.kill())
    const exit = once(child, 'exit')
    let log = ''
    for await (const chunk of child.stderr) {
      log += chunk
      if (log.includes('Gemini MCP connection details')) {
        client.resetAndDestroy()
        break
      }
    }
    assert.equal((await exit)[0], 0)
    assert.ok(
      !readdirSync(join(dir, '.scv-withgemini')).includes('connection.json'),
    )
  },
)

test(
  'concurrent clients share one tunnel until the last disconnect',
  { timeout: 12000 },
  async (t) => {
    const dir = scratch(t)
    const state = join(dir, '.scv-withgemini')
    writeFileSync(
      join(dir, 'cloudflared'),
      `#!/bin/sh
echo $$ >> "$HOME/starts"
echo https://shared.trycloudflare.com >&2
exec /bin/sleep 30
`,
      { mode: 0o700 },
    )
    const counter = join(dir, 'count.cjs')
    writeFileSync(
      counter,
      `if (process.argv[2] === '--http-service')
      require('node:fs').appendFileSync(process.env.HOME + '/launches', '1')`,
    )
    function launch(options = {}) {
      const child = spawn(process.execPath, ['dist/index.js'], {
        env: {
          SCV_AUTO_UPDATE: '0', HOME: dir,
          PATH: dir,
          GEMINI_LOCAL_PORT: '0',
          NODE_OPTIONS: '--require=' + counter,
          ...options,
        },
      })
      t.after(() => child.kill())
      return child
    }
    const a = launch(),
      b = launch()
    await Promise.all([checkContract(a), checkContract(b)])
    const config = join(state, 'connection.json')
    const first = readFileSync(config, 'utf8')
    assert.equal(
      readFileSync(join(dir, 'starts'), 'utf8').trim().split('\n').length,
      1,
    )
    assert.equal(readFileSync(join(dir, 'launches'), 'utf8'), '1')
    const other = launch({ GEMINI_ALLOW_SHELL: '1' })
    assert.equal((await once(other, 'exit'))[0], 1)
    a.kill('SIGKILL')
    await once(a, 'exit')
    const c = launch()
    await checkContract(c)
    assert.ok(first === readFileSync(config, 'utf8'))
    b.stdin.end()
    assert.equal((await once(b, 'exit'))[0], 0)
    assert.ok(first === readFileSync(config, 'utf8'))
    c.stdin.end()
    assert.equal((await once(c, 'exit'))[0], 0)
    assert.ok(!readdirSync(state).includes('connection.json'))
  },
)

test(
  'last client releases the fixed port for immediate restart',
  { timeout: 12000 },
  async (t) => {
    const dir = scratch(t)
    const listener = createTcpServer()
    listener.listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const port = String(listener.address().port)
    listener.close()
    await once(listener, 'close')
    for (const signal of ['SIGTERM', null]) {
      const child = spawn(process.execPath, ['dist/index.js'], {
        env: {
          SCV_AUTO_UPDATE: '0', HOME: dir,
          GEMINI_PUBLIC_ORIGIN: 'https://gemini.example.com',
          GEMINI_LOCAL_PORT: port,
        },
      })
      t.after(() => child.kill())
      await checkContract(child)
      const exit = once(child, 'exit')
      if (signal) child.kill(signal)
      else child.stdin.end()
      assert.equal((await exit)[0], 0)
      const files = readdirSync(join(dir, '.scv-withgemini'))
      assert.ok(!files.includes('connection.json'))
      assert.ok(!files.includes('service.sock'))
    }
  },
)

test(
  'broken stdout releases the client while stdin stays open',
  { timeout: 6000 },
  async (t) => {
    const dir = scratch(t)
    const child = spawn(process.execPath, ['dist/index.js'], {
      env: {
        SCV_AUTO_UPDATE: '0', HOME: dir,
        GEMINI_PUBLIC_ORIGIN: 'https://gemini.example.com',
        GEMINI_LOCAL_PORT: '0',
      },
    })
    t.after(() => child.kill())
    await checkContract(child)
    const exit = once(child, 'exit')
    child.stdout.destroy()
    child.stdin.write(
      '{"jsonrpc":"2.0","method":"tools/list","params":{},"id":99}\n',
    )
    assert.equal((await exit)[0], 1)
    assert.ok(
      !readdirSync(join(dir, '.scv-withgemini')).includes('connection.json'),
    )
  },
)

test('last client killed abruptly releases the tunnel and socket', { timeout: 8000 }, async (t) => {
  const dir = scratch(t)
  writeFileSync(join(dir, 'cloudflared'), `#!/bin/sh
echo $$ > "$HOME/tunnel"
echo https://exit.trycloudflare.com >&2
exec /bin/sleep 10
`, { mode: 0o700 })
  const child = spawn(process.execPath, ['dist/index.js'], {
    env: { SCV_AUTO_UPDATE: '0', HOME: dir, PATH: dir, GEMINI_LOCAL_PORT: '0' },
  })
  t.after(() => child.kill())
  await checkContract(child)
  const pid = Number(readFileSync(join(dir, 'tunnel'), 'utf8'))
  const exit = once(child, 'exit')
  child.kill('SIGKILL')
  await exit
  await new Promise((resolve) => setTimeout(resolve, 1200))
  const files = readdirSync(join(dir, '.scv-withgemini'))
  assert.ok(!files.includes('connection.json'))
  assert.ok(!files.includes('service.sock'))
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

test('wake metrics distinguish delivery, five minutes unclaimed and acceptance', async (t) => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:', async () => {})
  const call = await connect(t, developer(tasks))
  const { task_id: id } = await tasks.create(dir, true, 'review', 'work')
  await tasks.drain()
  const delivered = tasks.get(id)
  assert.ok(delivered.wake_requested_at)
  assert.ok(delivered.wake_delivered_at)
  const start = Date.parse(delivered.wake_delivered_at)
  const clock = t.mock.method(Date, 'now', () => start + 299999)
  assert.equal((await call('task_get', { id })).stale_wake, false)
  clock.mock.mockImplementation(() => start + 300000)
  const list = await call('task_list', { summary: true })
  assert.equal(list.tasks[0].stale_wake, true)
  assert.equal(list.tasks[0].unclaimed_secs, 300)
  clock.mock.restore()
  await tasks.claim()
  const accepted = await call('task_get', { id, compact: true })
  assert.ok(accepted.task.accepted_at)
  assert.ok(accepted.task.delivery_to_claim_ms >= 0)
  assert.equal(accepted.task.stale_wake, undefined)
})

test('migration replaces legacy indexes atomically and announces tool changes once', (t) => {
  const file = join(scratch(t), 'tasks.sqlite')
  const db = new DatabaseSync(file)
  db.exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE INDEX tasks_state ON tasks(json_extract(data,'$.state'));
    CREATE INDEX tasks_active ON tasks((json_extract(data,'$.state') NOT IN ('completed','failed','cancelled')));`)
  const job = { id: 'old', state: 'accepted', activity: ['old'], messages: [{ seq: 1 }, { seq: 1 }] }
  db.prepare('INSERT INTO tasks VALUES (?,?)').run(job.id, JSON.stringify(job))
  assert.throws(() => new Tasks(file), /UNIQUE/)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 0)
  assert.deepEqual(JSON.parse(db.prepare('SELECT data FROM tasks').get().data), job)
  job.messages.pop()
  db.prepare('UPDATE tasks SET data=?').run(JSON.stringify(job))
  const tasks = new Tasks(file)
  assert.deepEqual(tasks.get(job.id), job)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2)
  assert.equal(db.prepare('SELECT count(*) AS n FROM task_messages').get().n, 1)
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.equal(tasks.toolsChanged(), true)
  assert.equal(new Tasks(file).toolsChanged(), false)
  assert.equal(new Tasks(':memory:').toolsChanged(), false)
  db.close()
})

test('two writers append in order and stale completion cannot discard new messages', async (t) => {
  const dir = scratch(t)
  const file = join(dir, 'tasks.sqlite')
  const a = new Tasks(file)
  const b = new Tasks(file)
  const id = (await a.create(dir, true, 'review', 'test')).task_id
  await a.claim()
  const first = a.get(id)
  const second = b.get(id)
  assert.equal(a.message(first, 'owner', 'one'), 1)
  assert.equal(b.message(second, 'owner', 'two'), 2)
  first.state = 'completed'
  assert.throws(() => a.save(first, 'done'), /Task changed/)
  assert.deepEqual(a.get(id).messages.map(m => m.text), ['one', 'two'])
  assert.equal(b.get(id).state, 'accepted')
  const cursor = b.updates(id).next_cursor
  b.save(second, '검토 완료 ✅')
  b.save(second, 'next')
  const page = a.updates(id, cursor)
  assert.deepEqual(page.activity.lines.map(line => line.slice(25)), ['검토 완료 ✅', 'next'])
  assert.equal(page.next_cursor.activity, Buffer.byteLength(a.get(id).activity.join('\n') + '\n'))
})

test('legacy checkout recovery requires both the managed path and the initial refresh record', t => {
  const root = scratch(t)
  const file = join(root, 'tasks.sqlite')
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE tasks(id TEXT PRIMARY KEY, data TEXT NOT NULL)')
  const managed = join(root, '.scv-withgemini', 'gemini-agent')
  const refresh = '2026-01-01T00:00:00.000Z clone updated abc..def'
  for (const [id, workspace, line] of [
    ['confirmed', managed, refresh],
    ['exact', managed, 'manual wake required'],
    ['other', root, refresh],
  ]) {
    db.prepare('INSERT INTO tasks VALUES (?,?)').run(id, JSON.stringify({
      id, workspace, state: 'created', messages: [], activity: [line],
    }))
  }
  db.close()
  const tasks = new Tasks(file)
  assert.equal(tasks.info('confirmed').managed, true)
  assert.ok(!tasks.info('exact').managed)
  assert.ok(!tasks.info('other').managed)
})

test('shared service rejects a changed Gmail destination without printing it', { timeout: 9000 }, async t => {
  const home = scratch(t)
  const dir = join(home, '.scv-withgemini')
  mkdirSync(dir, { mode: 0o700 })
  const configure = to => writeFileSync(join(dir, 'gmail.json'), JSON.stringify({
    to, client_id: 'fixture', client_secret: 'fixture', refresh_token: 'fixture',
  }), {mode: 0o600})
  const start = () => {
    const child = spawn(process.execPath, ['dist/index.js'], {
      env: { SCV_AUTO_UPDATE: '0', HOME: home, GEMINI_LOCAL_PORT: '0', GEMINI_PUBLIC_ORIGIN: 'https://example.invalid' },
    })
    t.after(() => child.kill())
    return child
  }
  configure('first@example.com')
  const first = start()
  await checkContract(first)
  configure('second@example.com')
  const second = start()
  let log = ''
  second.stderr.on('data', chunk => { log += chunk })
  const exited = once(second, 'exit')
  second.stdin.end()
  assert.equal((await exited)[0], 1)
  assert.match(log, /settings differ/)
  assert.doesNotMatch(log, /example.com|fixture/)
  const closed = once(first, 'exit')
  first.stdin.end()
  assert.equal((await closed)[0], 0)
})

test('HTTP /mcp get_assignment long-poll wakes immediately on new task', { timeout: 8000 }, async (t) => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const origin = 'https://longpoll.example.com'
  const app = application(origin, 'secret-key', tasks)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port

  const redirect_uri = 'https://example.invalid/callback'
  const { client_id } = await (
    await fetch(base + '/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: [redirect_uri],
        token_endpoint_auth_method: 'none',
      }),
    })
  ).json()
  const code_verifier = 'c'.repeat(64)
  const code_challenge = createHash('sha256').update(code_verifier).digest('base64url')
  const auth = await fetch(
    base +
      '/authorize?' +
      new URLSearchParams({
        client_id,
        redirect_uri,
        response_type: 'code',
        code_challenge,
        code_challenge_method: 'S256',
        resource: origin + '/mcp',
      }),
  )
  const id = (await auth.text()).match(/name="id" value="([^"]+)"/)?.[1]
  const approval = await fetch(base + '/approve', {
    method: 'POST',
    redirect: 'manual',
    body: new URLSearchParams({ id, key: 'secret-key' }),
  })
  const code = new URL(approval.headers.get('location')).searchParams.get('code')
  const { access_token } = await (
    await fetch(base + '/token', {
      method: 'POST',
      body: new URLSearchParams({
        client_id,
        redirect_uri,
        code,
        code_verifier,
        grant_type: 'authorization_code',
      }),
    })
  ).json()

  const t0 = Date.now()
  const pollReq = fetch(base + '/mcp', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + access_token,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_assignment', arguments: { wait_secs: 5 } },
    }),
  })
  await new Promise((r) => setTimeout(r, 50))
  const created = await tasks.create(dir, true, 'review', 'http long-poll task')
  const res = await pollReq
  const elapsed = Date.now() - t0
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.result.structuredContent.task.id, created.task_id)
  assert.ok(elapsed < 2000, `expected immediate wake, took ${elapsed}ms`)
})
