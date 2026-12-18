import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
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
    const child = spawn(process.execPath, ['dist/index.js'], {
      env: { HOME: dir, PATH: dir, GEMINI_LOCAL_PORT: '0' },
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    t.after(() => child.kill())
    const workspace = join(dir, 'project')
    mkdirSync(workspace)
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
  const { task } = tasks.create(dir, false, 'edit', 'test')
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
test(
  'fixed public origin skips cloudflared and persists OAuth state across restarts',
  { timeout: 8000 },
  async (t) => {
    const dir = scratch(t)
    const emptyBin = join(dir, 'empty-bin')
    mkdirSync(emptyBin)
    const child = spawn(process.execPath, ['dist/index.js'], {
      env: {
        HOME: dir,
        PATH: emptyBin,
        GEMINI_LOCAL_PORT: '0',
        GEMINI_PUBLIC_ORIGIN: 'https://fixed.example.com/',
      },
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    t.after(() => child.kill())
    const workspace = join(dir, 'project')
    mkdirSync(workspace)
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
        HOME: dir,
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
