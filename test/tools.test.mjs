import { DatabaseSync } from 'node:sqlite'
import { InMemoryTaskStore } from '@modelcontextprotocol/sdk/experimental/tasks/stores/in-memory.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  existsSync,
  readdirSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { once } from 'node:events'
import { Tasks } from '../dist/tasks.js'
import { application } from '../dist/http.js'
import { developer, remote } from '../dist/mcp.js'

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-tools-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function connect(t, server) {
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '1' })
  await server.connect(b)
  await client.connect(a)
  t.after(() => client.close())
  return {
    client,
    call: async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args })
      if (r.isError) throw Error(r.content[0].text)
      return r.structuredContent
    },
  }
}

test('glob_files, search_files, git, run_check, rules, and opt-in run_command', async (t) => {
  const dir = scratch(t)
  const git = (...args) =>
    execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('init', '-b', 'feature')
  mkdirSync(join(dir, 'src'))
  mkdirSync(join(dir, 'node_modules/pkg'), { recursive: true })
  writeFileSync(join(dir, 'src/app.ts'), 'export const hello = "world"\n')
  writeFileSync(join(dir, 'README.md'), '# Demo\nhello world\n')
  writeFileSync(join(dir, '.env'), 'SECRET=123\n')
  writeFileSync(join(dir, 'cert.pem'), 'PRIVATE KEY\n')
  writeFileSync(join(dir, 'id_rsa'), 'SSH KEY\n')
  writeFileSync(join(dir, 'client_secret_1.json'), '{"secret":"x"}\n')
  mkdirSync(join(dir, '.scv-codegraph'))
  writeFileSync(join(dir, '.scv-codegraph/index.db'), 'hello\n')
  writeFileSync(join(dir, 'node_modules/pkg/index.js'), 'hello\n')
  symlinkSync('/tmp', join(dir, 'link'))
  git('add', 'src/app.ts', 'README.md')
  git(
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-m',
    'init',
  )
  writeFileSync(join(dir, 'src/app.ts'), 'export const hello = "updated"\n')

  const db = join(dir, 'tasks.sqlite')
  const tasks = new Tasks(db)
  tasks.setRules({ text: 'Always summarize in Korean.', branch: 'main' })
  tasks.setCheck(dir, 'ok', [process.execPath, '-e', 'console.log("check-ok")'])

  const dev = await connect(t, developer(tasks))
  const agentDefault = await connect(t, remote(tasks))
  const agentChecks = await connect(t, remote(tasks, { allowChecks: true }))
  const agentShell = await connect(
    t,
    remote(tasks, { allowShell: true, allowChecks: true }),
  )

  const defaultTools = (await agentDefault.client.listTools()).tools.map(
    (x) => x.name,
  )
  assert.ok(defaultTools.includes('glob_files'))
  assert.ok(defaultTools.includes('search_files'))
  assert.ok(defaultTools.includes('git'))
  assert.ok(!defaultTools.includes('run_check'))
  assert.ok(!defaultTools.includes('run_command'))

  const checkTools = (await agentChecks.client.listTools()).tools.map(
    (x) => x.name,
  )
  assert.ok(checkTools.includes('run_check'))
  assert.ok(!checkTools.includes('run_command'))

  const shellTools = (await agentShell.client.listTools()).tools.map(
    (x) => x.name,
  )
  assert.ok(shellTools.includes('run_command'))
  assert.ok(shellTools.includes('run_check'))

  // Review task: read-only tools work, run_check rejected
  const rev = await dev.call('task_create', {
    assistant: 'gemini-agent',
    kind: 'review',
    workspace: dir,
    workspace_exact: true,
    instructions: 'inspect repo',
  })
  const claimed = await agentDefault.call('get_assignment')
  assert.equal(claimed.task.id, rev.task_id)
  assert.equal(claimed.rules.text, 'Always summarize in Korean.')
  assert.equal(claimed.rules.branch, 'main')
  assert.deepEqual(claimed.checks, ['ok'])

  const globbed = await agentDefault.call('glob_files', {
    task_id: rev.task_id,
    pattern: '**/*.ts',
  })
  assert.deepEqual(globbed.files, ['src/app.ts'])

  const searched = await agentDefault.call('search_files', {
    task_id: rev.task_id,
    query: 'hello',
  })
  assert.ok(searched.matches.some((m) => m.path === 'src/app.ts'))
  assert.ok(!searched.matches.some((m) => m.path.includes('node_modules')))
  assert.ok(!searched.matches.some((m) => m.path === '.env'))
  assert.ok(!searched.matches.some((m) => m.path.includes('.scv-codegraph')))
  for (const sensitive of ['cert.pem', 'id_rsa', 'client_secret_1.json']) {
    await assert.rejects(
      agentDefault.call('read_files', {
        task_id: rev.task_id,
        paths: [sensitive],
      }),
      /Restricted/,
    )
  }

  const status = await agentDefault.call('git', {
    task_id: rev.task_id,
    action: 'status',
  })
  assert.match(status.output, /src\/app\.ts/)

  const diff = await agentDefault.call('git', {
    task_id: rev.task_id,
    action: 'diff',
  })
  assert.match(diff.output, /updated/)

  const log = await agentDefault.call('git', {
    task_id: rev.task_id,
    action: 'log',
    limit: 5,
  })
  assert.match(log.output, /init/)

  await assert.rejects(
    agentChecks.call('run_check', { task_id: rev.task_id, name: 'ok' }),
    /Read only/,
  )

  const submitted = await agentDefault.call('submit_result', {
    task_id: rev.task_id,
    summary: 'reviewed',
  })
  assert.match(submitted.branch_warning, /expected main, got feature/)
  assert.equal(submitted.recheck_within_secs, 120)
  assert.match(submitted.next_step, /get_assignment/)
  assert.match(submitted.next_step, /wait_secs=60/)

  // Long-poll get_assignment with wait_secs claims newly queued work immediately
  const waitPromise = agentDefault.call('get_assignment', { wait_secs: 5 })
  await new Promise((r) => setTimeout(r, 40))
  const followUp = await dev.call('task_create', {
    assistant: 'gemini-agent',
    kind: 'review',
    workspace: dir,
    workspace_exact: true,
    instructions: 'follow-up after submit',
  })
  const claimedFollowUp = await waitPromise
  assert.equal(claimedFollowUp.task.id, followUp.task_id)
  await agentDefault.call('submit_result', {
    task_id: followUp.task_id,
    summary: 'follow-up done',
  })

  // Edit task: run_check and opt-in run_command work
  const ed = await dev.call('task_create', {
    assistant: 'gemini-agent',
    kind: 'edit',
    workspace: dir,
    workspace_exact: true,
    instructions: 'run checks',
  })
  await agentShell.call('get_assignment')

  const checkOut = await agentShell.call('run_check', {
    task_id: ed.task_id,
    name: 'ok',
  })
  assert.equal(checkOut.exit_code, 0)
  assert.match(checkOut.stdout, /check-ok/)

  const cmdOut = await agentShell.call('run_command', {
    task_id: ed.task_id,
    command: 'echo shell-ok',
  })
  assert.equal(cmdOut.exit_code, 0)
  assert.match(cmdOut.stdout, /shell-ok/)
})

test('CLI subcommands for rules, check, and task', async (t) => {
  const home = scratch(t)
  const ws = join(home, 'repo')
  mkdirSync(ws)
  const run = (...args) =>
    execFileSync(process.execPath, [join(process.cwd(), 'dist/index.js'), ...args], {
      cwd: ws,
      env: { ...process.env, HOME: home },
      encoding: 'utf8',
    })

  const setRules = JSON.parse(
    run('rules', 'set', '--text', 'be concise', '--branch', 'main'),
  )
  assert.equal(setRules.text, 'be concise')
  assert.equal(setRules.branch, 'main')

  const showRules = JSON.parse(run('rules', 'show'))
  assert.equal(showRules.text, 'be concise')

  const setCheck = JSON.parse(
    run('check', 'set', '--workspace', ws, '--name', 'unit', '--', 'echo', 'hi'),
  )
  assert.equal(setCheck.name, 'unit')
  assert.deepEqual(setCheck.argv, ['echo', 'hi'])

  const listChecks = JSON.parse(run('check', 'list', '--workspace', ws))
  assert.equal(listChecks.length, 1)

  const removed = JSON.parse(
    run('check', 'remove', '--workspace', ws, '--name', 'unit'),
  )
  assert.equal(removed.removed, true)

  assert.match(run('task', 'list'), /No tasks/)
})

test('HTTP security: lockRegistration, approve rate limit, and audit logs', async (t) => {
  const logs = []
  const app = application(
    'https://demo.trycloudflare.com',
    'secret-key',
    new Tasks(':memory:'),
    undefined,
    { lockRegistration: true, onAudit: (line) => logs.push(line) },
  )
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port

  const reg = await fetch(base + '/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: ['https://example.invalid/cb'],
      token_endpoint_auth_method: 'none',
    }),
  })
  assert.equal(reg.status, 400)
  assert.ok(logs.some((l) => l.includes('register.blocked locked')))

  for (let i = 0; i < 10; i++) {
    const res = await fetch(base + '/approve', {
      method: 'POST',
      body: new URLSearchParams({ id: 'missing', key: 'wrong' }),
    })
    assert.equal(res.status, 403)
  }
  const limited = await fetch(base + '/approve', {
    method: 'POST',
    body: new URLSearchParams({ id: 'missing', key: 'wrong' }),
  })
  assert.equal(limited.status, 429)
  assert.ok(logs.some((l) => l.includes('approve.rate_limited')))

  const unauth = await fetch(base + '/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  assert.equal(unauth.status, 401)
  assert.ok(logs.some((l) => l.includes('mcp.auth_failed status=401')))
  assert.ok(!logs.some((l) => l.includes('secret-key')))
})

test('review remains read only when shell is enabled', async (t) => {
  const tasks = new Tasks(':memory:')
  const { task_id } = await tasks.create(scratch(t), true, 'review', 'inspect')
  const agent = await connect(t, remote(tasks, { allowShell: true }))
  await agent.call('get_assignment')
  await assert.rejects(
    agent.call('run_command', { task_id, command: 'true' }),
    /Read only/,
  )
})

test('a stale writer cannot reopen a cancelled task', async (t) => {
  const dir = scratch(t)
  const file = join(dir, 'tasks.sqlite')
  const server = new Tasks(file)
  const cli = new Tasks(file)
  await server.create(dir, true, 'edit', 'work')
  const { task } = await server.claim()
  cli.cancel(task.id)
  assert.throws(() => server.message(task, 'owner', 'late'), /changed/)
  assert.equal(server.get(task.id).state, 'cancelled')
})

test('limited lists and assignment skip closed task bodies', async (t) => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const dev = await connect(t, developer(tasks))
  for (let i = 0; i < 20; i++)
    tasks.cancel((await tasks.create(dir, true, 'review', 'old')).task_id)
  const a = await tasks.create(dir, true, 'review', 'a')
  const b = await tasks.create(dir, true, 'edit', 'b')
  const parse = t.mock.method(JSON, 'parse')
  const page = await dev.call('task_list', { state: 'active', limit: 1, summary: true })
  assert.deepEqual(page.tasks.map(x => x.id), [b.task_id])
  assert.equal((await tasks.claim()).task.id, a.task_id)
  const old = parse.mock.calls.filter(c => String(c.arguments[0]).includes('"instructions":"old"'))
  assert.equal(old.length, 0)
})

test('compact receipts, assignment and incremental UTF-8 pages preserve full history', async (t) => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const dev = await connect(t, developer(tasks))
  const agent = await connect(t, remote(tasks))
  const created = await dev.call('task_create', {
    assistant: 'gemini-agent', kind: 'review', workspace: dir,
    workspace_exact: true, instructions: '검토'.repeat(2000), compact: true,
  })
  const id = created.task_id
  assert.ok(id && !created.task)
  assert.ok(!(await dev.call('task_wake', { id, compact: true })).task)
  await agent.call('get_assignment')
  await dev.call('task_send', { id, text: '확인' })
  const claim = await agent.call('get_assignment', { compact: true })
  assert.equal(claim.task.activity, undefined)
  assert.deepEqual(claim.task.messages.map(m => m.text), ['확인'])
  assert.deepEqual((await agent.call('get_assignment', { compact: true })).task.messages, [])
  tasks.save(tasks.get(id), '작업 완료')
  const full = await dev.call('task_get', { id })
  assert.equal(full.instructions, full.task.instructions)
  const first = await dev.call('task_get', { id, compact: true, activity_limit: 2 })
  assert.equal(first.instructions, undefined)
  assert.equal(first.task.instructions, full.instructions)
  const lines = [...first.activity.lines]
  let page = first
  while (page.more) {
    page = await dev.call('task_get', {
      id, updates_only: true, activity_limit: 2, after: page.next_cursor,
    })
    assert.equal(page.task.instructions, undefined)
    assert.equal(page.task.id, id)
    assert.deepEqual(page.messages, [])
    assert.ok(page.activity.lines.length > 0 && page.activity.lines.length <= 2)
    lines.push(...page.activity.lines)
  }
  assert.deepEqual(lines, full.activity.lines)
  assert.deepEqual(page.next_cursor, full.next_cursor)
  assert.ok(JSON.stringify(page).length < JSON.stringify(full).length / 5)
})

test('CLI flushes large status output before exit', async (t) => {
  const home = scratch(t)
  const dir = join(home, '.scv-withgemini')
  mkdirSync(dir, { mode: 0o700 })
  const tasks = new Tasks(join(dir, 'tasks.sqlite'))
  const instructions = 'x'.repeat(500000)
  const { task_id } = await tasks.create(process.cwd(), true, 'review', instructions)
  const output = execFileSync(process.execPath, ['dist/index.js', 'task', 'status', task_id], {
    env: { HOME: home }, encoding: 'utf8',
  })
  assert.ok(output.length > instructions.length)
  assert.equal(JSON.parse(output).instructions, instructions)
})

test('task_wait skips unchanged history and sees cancellation from another connection', async (t) => {
  const file = join(scratch(t), 'tasks.sqlite')
  const tasks = new Tasks(file)
  const other = new Tasks(file)
  const { task_id } = await tasks.create(scratch(t), true, 'review', 'wait')
  const store = new InMemoryTaskStore()
  t.after(() => store.cleanup())
  const { client } = await connect(t, developer(tasks, store))
  const reads = t.mock.method(tasks, 'get')
  const { CreateTaskResultSchema, CallToolResultSchema } = await import('@modelcontextprotocol/sdk/types.js')
  const { task } = await client.request({
    method: 'tools/call', params: {
      name: 'task_wait', arguments: { task_id, timeout_secs: 5 }, task: { ttl: 10000 },
    },
  }, CreateTaskResultSchema)
  await new Promise(resolve => setTimeout(resolve, 520))
  other.cancel(task_id)
  await new Promise(resolve => setTimeout(resolve, 400))
  const result = await client.request({
    method: 'tasks/result', params: { taskId: task.taskId },
  }, CallToolResultSchema)
  assert.equal(result.structuredContent.state, 'cancelled')
  assert.equal(reads.mock.callCount(), 0)
})

test('task_wait defaults direct calls to 10s while empty task keeps async limits', async (t) => {
  const file = join(scratch(t), 'tasks.sqlite')
  const tasks = new Tasks(file)
  const { task_id } = await tasks.create(scratch(t), true, 'review', 'wait')
  const store = new InMemoryTaskStore()
  t.after(() => store.cleanup())
  const { client } = await connect(t, developer(tasks, store))
  const { CreateTaskResultSchema, CallToolResultSchema } = await import('@modelcontextprotocol/sdk/types.js')
  const start = Date.now()
  const directDefault = await client.callTool({
    name: 'task_wait', arguments: { task_id },
  })
  const elapsed = Date.now() - start
  assert.equal(directDefault.isError, undefined)
  assert.equal(directDefault.structuredContent.timed_out, true)
  assert.ok(elapsed >= 9500 && elapsed < 15000, `expected ~10s default, got ${elapsed}ms`)
  const { task } = await client.request({
    method: 'tools/call', params: {
      name: 'task_wait', arguments: { task_id, timeout_secs: 60 }, task: {},
    },
  }, CreateTaskResultSchema)
  assert.equal(task.status, 'working')
  tasks.cancel(task_id)
  await new Promise(resolve => setTimeout(resolve, 400))
  const done = await client.request({
    method: 'tasks/result', params: { taskId: task.taskId },
  }, CallToolResultSchema)
  assert.equal(done.structuredContent.state, 'cancelled')
  assert.equal(done.structuredContent.timed_out, false)
})

test('watch rejects a nonnumeric timeout instead of waiting indefinitely', async (t) => {
  const home = scratch(t)
  const dir = join(home, '.scv-withgemini')
  mkdirSync(dir, { mode: 0o700 })
  const tasks = new Tasks(join(dir, 'tasks.sqlite'))
  const { task_id } = await tasks.create(dir, true, 'review', 'watch')
  const out = spawnSync(process.execPath, [
    'dist/index.js', 'task', 'watch', task_id, '--timeout-secs', 'invalid',
  ], { env: { HOME: home }, encoding: 'utf8', timeout: 2000 })
  assert.equal(out.status, 1)
  assert.match(out.stderr, /timeout-secs/)
})

test('failed local clone leaves no checkout staging directory', async (t) => {
  const dir = scratch(t)
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('init')
  git('remote', 'add', 'origin', join(dir, 'missing'))
  const tasks = new Tasks(':memory:')
  await assert.rejects(() => tasks.create(dir, false, 'review', 'test'))
  assert.deepEqual(readdirSync(join(dir, '.scv-withgemini')), ['.gitignore'])
})

test('legacy database upgrade preserves cursors, messages and the one-time tool notice', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const file = join(scratch(t), 'tasks.sqlite')
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE tasks(id TEXT PRIMARY KEY, data TEXT NOT NULL)')
  const old = {
    id: 'legacy', assistant: 'gemini-agent', state: 'accepted', kind: 'review',
    workspace: scratch(t), instructions: 'inspect', activity: ['시작', '다음'],
    result: null, messages: [{ seq: 1, actor: 'owner', text: 'go' }], seen: 0,
  }
  db.prepare('INSERT INTO tasks VALUES (?,?)').run(old.id, JSON.stringify(old))
  db.close()
  const tasks = new Tasks(file)
  assert.deepEqual(tasks.get(old.id), old)
  assert.equal(tasks.toolsChanged(), true)
  assert.equal(new Tasks(file).toolsChanged(), false)
  const page = tasks.updates(old.id, { activity: Buffer.byteLength('시작\n'), messages: 0 })
  assert.deepEqual(page.activity.lines, ['다음'])
  assert.deepEqual(page.messages, old.messages)
  assert.equal(tasks.message(tasks.get(old.id), 'owner', 'again'), 2)
  assert.equal(tasks.get(old.id).messages.length, 2)
})

test('managed git refresh keeps local changes, fetch is unavailable in exact workspaces', async (t) => {
  const dir = scratch(t)
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args,
  ], { cwd: dir, stdio: 'pipe' })
  git('init', '-b', 'main')
  git('remote', 'add', 'origin', dir)
  const commit = text => {
    writeFileSync(join(dir, 'file'), text)
    git('add', 'file')
    git('commit', '-m', text)
  }
  commit('one')
  const tasks = new Tasks(':memory:')
  const first = await tasks.create(dir, false, 'review', 'first')
  tasks.cancel(first.task_id)
  commit('two')
  const second = await tasks.create(dir, false, 'review', 'second')
  const clone = second.task.workspace
  assert.equal(git('-C', clone, 'show', 'HEAD:file').toString(), 'one')
  const agent = await connect(t, remote(tasks))
  await agent.call('get_assignment')
  assert.equal(git('-C', clone, 'show', 'HEAD:file').toString(), 'two')
  commit('three')
  await agent.call('git', { task_id: second.task_id, action: 'fetch' })
  assert.equal(git('-C', clone, 'show', 'origin/main:file').toString(), 'three')
  assert.equal(git('-C', clone, 'show', 'HEAD:file').toString(), 'two')
  tasks.cancel(second.task_id)
  writeFileSync(join(clone, 'file'), 'local')
  const third = await tasks.create(dir, false, 'edit', 'third')
  const claimed = await agent.call('get_assignment')
  assert.ok(claimed.task.activity.some(line => line.includes('local changes')))
  assert.equal(readFileSync(join(clone, 'file'), 'utf8'), 'local')
  tasks.cancel(third.task_id)
  const exact = await tasks.create(clone, true, 'edit', 'exact')
  await agent.call('get_assignment')
  await assert.rejects(agent.call('git', { task_id: exact.task_id, action: 'fetch' }), /managed/)
})

test('setup and help work without creating local state', (t) => {
  const home = scratch(t)
  for (const arg of ['setup', '--help', '-h', 'help']) {
    const output = execFileSync(process.execPath, ['dist/index.js', arg], {
      env: { HOME: home }, encoding: 'utf8',
    })
    if (arg === 'setup') {
      for (const term of ['get_assignment', 'task_create', 'wake_failed', 'gmail-login',
        'GEMINI_ALLOW_CHECKS', 'GEMINI_ALLOW_SHELL', 'GEMINI_LOCK_REGISTRATION',
        'GEMINI_PUBLIC_ORIGIN', 'connection.json', 'approvalKey', 'command = npx'])
        assert.ok(output.includes(term), term)
    } else {
      assert.match(output, /task watch/)
      assert.ok(output.includes('github:scv-kr/scv-withgemini setup'))
    }
  }
  assert.deepEqual(readdirSync(home), [])
})

test('an invalid legacy row rolls back the complete migration', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const file = join(scratch(t), 'tasks.sqlite')
  const db = new DatabaseSync(file)
  db.exec("CREATE TABLE tasks(id TEXT PRIMARY KEY, data TEXT NOT NULL); INSERT INTO tasks VALUES ('bad','{}')")
  assert.throws(() => new Tasks(file), /Task id mismatch/)
  assert.deepEqual(db.prepare('PRAGMA table_info(tasks)').all().map(x => x.name), ['id', 'data'])
  assert.equal(db.prepare('SELECT data FROM tasks').get().data, '{}')
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 0)
  db.close()
})

async function waitForFile(path) {
  for (let i = 0; i < 200; i++) {
    if (existsSync(path)) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('Missing file ' + path)
}

test('checks keep serving requests and retain results across concurrent owner messages', async t => {
  const dir = scratch(t)
  const file = join(dir, 'tasks.sqlite')
  const tasks = new Tasks(file)
  const owner = new Tasks(file)
  const agent = await connect(t, remote(tasks, { allowChecks: true }))
  const task_id = (await tasks.create(dir, true, 'edit', 'work')).task_id
  await agent.call('get_assignment')
  tasks.setCheck(dir, 'demo', ['/bin/sh', '-c',
    'echo started > started; while [ ! -f proceed ]; do sleep .02; done; echo done'], 3)
  const running = agent.call('run_check', { task_id, name: 'demo' })
  await waitForFile(join(dir, 'started'))
  assert.ok((await agent.call('list_dir', { task_id })).entries.length)
  owner.message(owner.get(task_id), 'owner', 'new instructions')
  writeFileSync(join(dir, 'proceed'), 'yes')
  const result = await running
  assert.equal(result.exit_code, 0)
  assert.equal(result.stdout.trim(), 'done')
  assert.deepEqual(result.owner_updates.map(m => m.text), ['new instructions'])
  assert.equal(tasks.get(task_id).activity.filter(x => x.includes('check demo exit=0')).length, 1)
  assert.equal((await agent.call('get_assignment', { compact: true })).task.messages.length, 0)
})

test('task cancellation interrupts shell descendants without reopening the task', async t => {
  const dir = scratch(t)
  const file = join(dir, 'tasks.sqlite')
  const tasks = new Tasks(file)
  const owner = new Tasks(file)
  const agent = await connect(t, remote(tasks, { allowShell: true }))
  const task_id = (await tasks.create(dir, true, 'edit', 'work')).task_id
  await agent.call('get_assignment')
  const running = agent.call('run_command', {
    task_id, command: "(trap '' TERM; echo start > started; sleep 1.2; echo late > late) & wait",
  })
  await waitForFile(join(dir, 'started'))
  owner.cancel(task_id)
  const result = await running
  assert.equal(result.cancelled, true)
  assert.equal(result.timed_out, false)
  await new Promise(resolve => setTimeout(resolve, 1300))
  assert.equal(existsSync(join(dir, 'late')), false)
  assert.equal(owner.get(task_id).state, 'cancelled')
})

test('parallel reviews share two slots but keep messages, resumes and results separate', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(join(dir, 'tasks.sqlite'))
  const agent = await connect(t, remote(tasks))
  const ids = []
  for (const name of ['a', 'ab', 'c']) {
    const path = join(dir, name)
    mkdirSync(path)
    ids.push((await tasks.create(path, true, 'review', name)).task_id)
  }
  const [a, b, c] = ids
  const claim = args => agent.call('get_assignment', args)
  assert.equal((await claim({ parallel_with: a })).task, null)
  assert.equal((await claim()).task.id, a)
  assert.equal((await claim({ parallel_with: b })).task, null)
  const attempts = await Promise.all([claim({ parallel_with: a }), claim({ parallel_with: a })])
  assert.deepEqual(attempts.filter(r => r.task).map(r => r.task.id), [b])
  assert.equal((await claim()).task.id, a)
  assert.equal((await claim({ parallel_with: b })).task, null)
  tasks.message(tasks.info(b), 'owner', 'second only')
  const resumed = await claim({ compact: true, known_task_id: b })
  assert.equal(resumed.task.id, b)
  assert.equal(resumed.task.instructions, undefined)
  assert.deepEqual(resumed.task.messages.map(m => m.text), ['second only'])
  assert.deepEqual(tasks.get(a).messages, [])
  await agent.call('submit_result', { task_id: b, summary: 'B' })
  assert.equal(tasks.get(b).result.summary, 'B')
  assert.equal(tasks.get(a).state, 'accepted')
  assert.equal((await claim({ parallel_with: b })).task, null)
  assert.equal((await claim({ parallel_with: a })).task.id, c)
  tasks.cancel(a)
  assert.equal((await claim()).task.id, c)
})

test('parallel review cannot bypass overlapping paths, edits or sessions at the queue head', async t => {
  const dir = scratch(t)
  const a = join(dir, 'a'), b = join(dir, 'b'), nested = join(a, 'sub')
  mkdirSync(nested, { recursive: true })
  mkdirSync(b)
  for (const [first, next, kind, session] of [
    [a, a, 'review', false], [a, nested, 'review', false], [nested, a, 'review', false],
    [a, b, 'edit', false], [a, b, 'review', true],
  ]) {
    const tasks = new Tasks(':memory:')
    const id = (await tasks.create(first, true, 'review', 'first')).task_id
    const second = (await tasks.create(next, true, kind, 'second', session)).task_id
    await tasks.create(b, true, 'review', 'third')
    await tasks.claim()
    assert.equal((await tasks.claim(false, undefined, 32, undefined, id)).task, null)
    tasks.cancel(id)
    assert.equal((await tasks.claim()).task.id, second)
  }
})

test('compact resume does not rewrite unchanged jobs and omits only known instructions', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const agent = await connect(t, remote(tasks))
  const id = (await tasks.create(dir, true, 'review', 'instructions')).task_id
  await agent.call('get_assignment')
  const initial = tasks.get(id)
  await agent.call('get_assignment', { compact: true })
  await agent.call('get_assignment')
  assert.deepEqual(tasks.get(id), initial)
  const same = await agent.call('get_assignment', { compact: true, known_task_id: id })
  assert.equal(same.task.instructions, undefined)
  tasks.cancel(id)
  await tasks.create(dir, true, 'review', 'different')
  const next = await agent.call('get_assignment', { compact: true, known_task_id: id })
  assert.equal(next.task.instructions, 'different')
})

test('unread pages advance only delivered messages and keep submission blocked', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const agent = await connect(t, remote(tasks))
  const task_id = (await tasks.create(dir, true, 'review', 'work')).task_id
  const job = (await tasks.claim()).task
  for (let i = 0; i < 100; i++) tasks.message(job, 'owner', 'x'.repeat(4096))
  const first = await agent.call('get_assignment', { compact: true })
  assert.ok(first.task.messages.length <= 32)
  assert.ok(Buffer.byteLength(JSON.stringify(first.task.messages)) <= 65536)
  assert.equal(first.more, true)
  const second = await agent.call('list_dir', { task_id })
  assert.equal(second.more_owner_updates, true)
  await assert.rejects(agent.call('submit_result', { task_id, summary: 'done' }), /owner updates/)
  const seq = [...first.task.messages, ...second.owner_updates].map(m => m.seq)
  while (seq.length < 100) {
    const page = await agent.call('get_assignment', { compact: true, message_limit: 7 })
    assert.ok(page.task.messages.length > 0 && page.task.messages.length <= 7)
    seq.push(...page.task.messages.map(m => m.seq))
    assert.equal(page.more, seq.length < 100)
  }
  assert.deepEqual(seq, Array.from({ length: 100 }, (_, i) => i + 1))
  await agent.call('submit_result', { task_id, summary: 'done' })
})

test('a disconnect stops the command and leaves undelivered updates unread', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const shutdown = new AbortController()
  const worker = await connect(t, remote(tasks, { allowShell: true, signal: shutdown.signal }))
  const other = await connect(t, remote(tasks, { allowShell: true }))
  const task_id = (await tasks.create(dir, true, 'edit', 'work')).task_id
  const job = (await tasks.claim()).task
  const running = worker.call('run_command', { task_id, command: 'echo hello > ready; sleep 2' })
  await waitForFile(join(dir, 'ready'))
  await assert.rejects(other.call('submit_result', { task_id, summary: 'done' }), /still running/)
  tasks.message(job, 'owner', 'please check')
  shutdown.abort()
  assert.equal((await running).cancelled, true)
  const next = await other.call('get_assignment', { compact: true })
  assert.deepEqual(next.task.messages.map(m => m.text), ['please check'])
  assert.equal(next.task.state, 'accepted')
})

test('a command timeout releases the task for another command', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const agent = await connect(t, remote(tasks, { allowShell: true }))
  const task_id = (await tasks.create(dir, true, 'edit', 'work')).task_id
  await tasks.claim()
  const result = await agent.call('run_command', { task_id, command: 'sleep 3', timeout_secs: 1 })
  assert.equal(result.timed_out, true)
  assert.equal(result.exit_code, 124)
  const after = await agent.call('run_command', { task_id, command: 'echo next' })
  assert.equal(after.stdout.trim(), 'next')
})

test('a slow git operation does not stall other workspace requests', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const task_id = (await tasks.create(dir, true, 'review', 'git')).task_id
  await tasks.claim()
  const agent = await connect(t, remote(tasks))
  writeFileSync(join(dir, 'git'), '#!/bin/sh\necho yes > running\n/bin/sleep 0.6\necho ok > finished\necho status\n', { mode: 0o700 })
  const previous = process.env.PATH
  t.after(() => { process.env.PATH = previous })
  process.env.PATH = dir
  const status = agent.call('git', { task_id, action: 'status' })
  await waitForFile(join(dir, 'running'))
  const list = await agent.call('list_dir', { task_id })
  assert.ok(list.entries.some(e => e.path === 'running'))
  const finishedEarly = existsSync(join(dir, 'finished'))
  assert.match((await status).output, /status/)
  assert.equal(finishedEarly, false)
})

test('search yields before finishing and concurrent edits keep both changes', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const task_id = (await tasks.create(dir, true, 'edit', 'files')).task_id
  await tasks.claim()
  const agent = await connect(t, remote(tasks))
  for (let i = 0; i < 150; i++) writeFileSync(join(dir, String(i)), 'alpha beta')
  const searching = agent.call('search_files', { task_id, query: 'absent' })
  const first = await Promise.race([
    searching.then(() => 'search'),
    new Promise(resolve => setImmediate(() => resolve('tick'))),
  ])
  assert.deepEqual((await searching).matches, [])
  assert.equal(first, 'tick')
  await Promise.all(['alpha', 'beta'].map(old => agent.call('edit_file', {
    task_id, path: '1', old, new: old.toUpperCase(),
  })))
  const out = await agent.call('read_files', { task_id, paths: ['1', '2'] })
  assert.deepEqual(out.files.map(f => f.content), ['ALPHA BETA', 'alpha beta'])
})

test('busy result storage retries only the database write, never the command', async t => {
  const dir = scratch(t)
  const file = join(dir, 'tasks.sqlite')
  const tasks = new Tasks(file)
  const task_id = (await tasks.create(dir, true, 'edit', 'once')).task_id
  await tasks.claim()
  const other = new DatabaseSync(file)
  t.after(() => other.close())
  const agent = await connect(t, remote(tasks, { allowShell: true }))
  const running = agent.call('run_command', {
    task_id,
    command: 'echo run >> count; while [ ! -f release ]; do sleep .02; done; echo done > done',
    timeout_secs: 3,
  })
  await waitForFile(join(dir, 'count'))
  other.exec('BEGIN IMMEDIATE')
  try {
    writeFileSync(join(dir, 'release'), '')
    await waitForFile(join(dir, 'done'))
    await new Promise(resolve => setTimeout(resolve, 150))
  } finally {
    other.exec('ROLLBACK')
  }
  assert.equal((await running).exit_code, 0)
  assert.equal(readFileSync(join(dir, 'count'), 'utf8'), 'run\n')
  assert.equal(tasks.get(task_id).activity.filter(line => line.includes('command exit=0')).length, 1)
})

test('search and glob find files after 5000 entries and resume within one file', async t => {
  const dir = scratch(t)
  for (let i = 0; i < 5000; i++) writeFileSync(join(dir, 'a' + i), '')
  mkdirSync(join(dir, 'nested'))
  writeFileSync(join(dir, 'nested/target.txt'), 'find\nfind\nfind')
  writeFileSync(join(dir, 'nested/target2.txt'), 'find')
  const tasks = new Tasks(':memory:')
  const task_id = (await tasks.create(dir, true, 'review', 'search')).task_id
  const agent = await connect(t, remote(tasks))
  await agent.call('get_assignment')
  const glob = { task_id, pattern: '**/*.txt', max_results: 1 }
  const first = await agent.call('glob_files', glob)
  assert.deepEqual(first.files, ['nested/target.txt'])
  assert.equal(first.truncated, true)
  const second = await agent.call('glob_files', { ...glob, cursor: first.next_cursor })
  assert.deepEqual(second.files, ['nested/target2.txt'])
  assert.equal(second.truncated, false)
  const search = { task_id, query: 'find', max_results: 2 }
  const a = await agent.call('search_files', search)
  assert.deepEqual(a.matches.map(m => m.line), [1, 2])
  assert.equal(a.truncated, true)
  const b = await agent.call('search_files', { ...search, cursor: a.next_cursor })
  assert.deepEqual(b.matches.map(m => m.line), [3, 1])
  assert.equal(b.truncated, false)
})

test('read_files returns inclusive UTF-8 line ranges from a large file', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const task_id = (await tasks.create(dir, true, 'review', 'read')).task_id
  const agent = await connect(t, remote(tasks))
  await agent.call('get_assignment')
  writeFileSync(join(dir, 'large'), '한글\r\n'.repeat(150000) + '끝')
  const args = {task_id, paths: ['large'], start_line: 150000, end_line: 150001}
  const page = await agent.call('read_files', args)
  assert.equal(page.files[0].content, '한글\r\n끝')
  await assert.rejects(agent.call('read_files', {...args, end_line: 5}), /end_line/)
  await assert.rejects(agent.call('read_files', {...args, paths: ['.env']}), /Restricted/)

  writeFileSync(join(dir, 'a.txt'), 'a1\na2\na3\n')
  writeFileSync(join(dir, 'b.txt'), 'b1\nb2\nb3\n')
  const multi = await agent.call('read_files', {
    task_id,
    ranges: [
      { path: 'a.txt', start_line: 1, end_line: 2 },
      { path: 'b.txt', start_line: 2, end_line: 3 },
    ],
  })
  assert.deepEqual(multi.files, [
    { path: 'a.txt', content: 'a1\na2\n' },
    { path: 'b.txt', content: 'b2\nb3\n' },
  ])
  await assert.rejects(agent.call('read_files', { task_id }), /Provide paths or ranges/)

  const fakeGoogleKey = 'AIza' + 'A'.repeat(35)
  const fakeGhToken = 'ghp_' + 'B'.repeat(36)
  writeFileSync(
    join(dir, 'secrets.txt'),
    `key=${fakeGoogleKey}\ngh=${fakeGhToken}\nAuthorization: Bearer topsecret123\n-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n`,
  )
  const shielded = await agent.call('read_files', {
    task_id,
    paths: ['secrets.txt'],
  })
  const text = shielded.files[0].content
  assert.ok(!text.includes(fakeGoogleKey))
  assert.ok(!text.includes(fakeGhToken))
  assert.ok(!text.includes('topsecret123'))
  assert.ok(!text.includes('abc'))
  assert.match(text, /\[REDACTED\]/)
  assert.match(text, /\[REDACTED_PRIVATE_KEY\]/)

  const filesOnly = await agent.call('search_files', {
    task_id,
    query: 'a1',
    files_only: true,
  })
  assert.deepEqual(filesOnly.files, [{ path: 'a.txt', count: 1 }])
  assert.equal('matches' in filesOnly, false)

  const editTask = (await tasks.create(dir, true, 'edit', 'batch edit')).task_id
  await agent.call('submit_result', { task_id, summary: 'done' })
  await agent.call('get_assignment')
  await agent.call('edit_file', {
    task_id: editTask,
    path: 'a.txt',
    edits: [
      { old: 'a1', new: 'A1' },
      { old: 'a3', new: 'A3' },
    ],
  })
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'A1\na2\nA3\n')

  writeFileSync(
    join(dir, 'sample.ts'),
    'export function alpha() {\n  return 1\n}\nexport class Beta {\n}\n',
  )
  const outlined = await agent.call('outline_files', {
    task_id: editTask,
    paths: ['sample.ts'],
  })
  assert.deepEqual(outlined.files[0].symbols, [
    { line: 1, text: 'export function alpha() {' },
    { line: 4, text: 'export class Beta {' },
  ])

  const batch = await agent.call('batch_inspect', {
    task_id: editTask,
    ops: [
      { op: 'glob', pattern: '*.ts' },
      { op: 'search', query: 'Beta', files_only: true },
      { op: 'read', path: 'sample.ts', start_line: 1, end_line: 3 },
      { op: 'outline', path: 'sample.ts' },
    ],
  })
  assert.equal(batch.results.length, 4)
  assert.equal(batch.results.every((r) => r.ok), true)
  assert.deepEqual(batch.results[0].data.files, ['sample.ts'])
  assert.deepEqual(batch.results[1].data.files, [{ path: 'sample.ts', count: 1 }])
  assert.equal(batch.results[2].data.content, 'export function alpha() {\n  return 1\n}\n')
  assert.equal(batch.results[3].data.symbols.length, 2)

  await agent.call('edit_file', {
    task_id: editTask,
    files: [
      { path: 'a.txt', edits: [{ old: 'a2', new: 'A2' }] },
      { path: 'b.txt', edits: [{ old: 'b1', new: 'B1' }] },
    ],
  })
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'A1\nA2\nA3\n')
  assert.equal(readFileSync(join(dir, 'b.txt'), 'utf8'), 'B1\nb2\nb3\n')

  tasks.setCheck(dir, 'c1', [process.execPath, '-e', 'console.log("ok1")'], 10)
  tasks.setCheck(dir, 'c2', [process.execPath, '-e', 'console.log("ok2")'], 10)
  const checkAgent = await connect(t, remote(tasks, { allowChecks: true }))
  const multiChecks = await checkAgent.call('run_check', {
    task_id: editTask,
    names: ['c1', 'c2'],
  })
  assert.equal(multiChecks.results.length, 2)
  assert.equal(multiChecks.results[0].exit_code, 0)
  assert.match(multiChecks.results[0].stdout, /ok1/)
  assert.equal(multiChecks.results[1].exit_code, 0)
  assert.match(multiChecks.results[1].stdout, /ok2/)

  await assert.rejects(
    agent.call('edit_file', {
      task_id: editTask,
      files: [
        { path: 'a.txt', edits: [{ old: 'A1', new: 'x' }] },
        { path: 'a.txt', edits: [{ old: 'A2', new: 'y' }] },
      ],
    }),
    /Duplicate file path/,
  )
  await assert.rejects(
    checkAgent.call('run_check', {
      task_id: editTask,
      names: ['c1', 'c1'],
    }),
    /Duplicate check names/,
  )
})

test('large diff pages reconstruct Git output and detect changes between pages', async t => {
  const dir = scratch(t)
  const git = (...args) => execFileSync('git', args, {cwd:dir, encoding:'utf8', maxBuffer: 3000000})
  git('init', '-q')
  writeFileSync(join(dir, 'file'), 'before\n')
  git('add','file')
  writeFileSync(join(dir, 'file'), '가나다라마바\n'.repeat(60000))
  const expected = git('diff')
  const tasks = new Tasks(':memory:')
  const task_id = (await tasks.create(dir, true, 'review', 'diff')).task_id
  const agent = await connect(t, remote(tasks))
  await agent.call('get_assignment')
  const args = {task_id, action:'diff'}
  const first = await agent.call('git', args)
  assert.equal(first.truncated, true)
  let page = first
  let out = page.output
  while (page.truncated) {
    assert.ok(page.next_cursor)
    page = await agent.call('git', {...args, cursor: page.next_cursor})
    assert.ok(Buffer.byteLength(page.output) <= 65536)
    out += page.output
    assert.ok(out.length <= expected.length)
  }
  assert.equal(out === expected, true)
  writeFileSync(join(dir, 'file'), 'changed')
  await assert.rejects(agent.call('git', {...args, cursor:first.next_cursor}), /changed/)
})

test('enqueue and resume leave the accepted checkout unchanged until the next claim', async t => {
  const dir = scratch(t)
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  const commit = text => {
    writeFileSync(join(dir, 'sample'), text)
    git('add', 'sample')
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', text)
  }
  commit('first')
  git('remote', 'add', 'origin', dir)
  const file = join(dir, 'tasks.sqlite')
  const local = new Tasks(file)
  const queue = new Tasks(file)
  const first = await local.create(dir, false, 'review', 'first')
  const accepted = await queue.claim()
  const sample = join(accepted.task.workspace, 'sample')
  commit('second')
  const second = await local.create(dir, false, 'review', 'second')
  assert.equal(readFileSync(sample, 'utf8'), 'first')
  assert.equal((await queue.claim()).task.id, first.task_id)
  assert.equal(readFileSync(sample, 'utf8'), 'first')
  local.cancel(first.task_id)
  const claims = await Promise.all([queue.claim(), queue.claim()])
  assert.ok(claims.every(r => r.task.id === second.task_id))
  assert.deepEqual(claims.map(r => r.resumed), [false, true])
  assert.equal(readFileSync(sample, 'utf8'), 'second')
})

test('streamed search finds split UTF-8 matches, centers long lines and pages context', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const task_id = (await tasks.create(dir, true, 'review', 'scan')).task_id
  const agent = await connect(t, remote(tasks))
  await agent.call('get_assignment')
  const prefix = '이전\r\n'
  const padding = 'x'.repeat(17 * 65536 - Buffer.byteLength(prefix) - 2)
  writeFileSync(join(dir, 'log'), prefix + padding + '한글찾기 tail\r\n사이\r\n한글찾기 two\n끝')
  const args = {task_id, query:'한글찾기', max_results:1, context_lines:1}
  const first = await agent.call('search_files', args)
  assert.equal(first.streamed_files, 1)
  assert.equal(first.scanned_files, 1)
  assert.equal(first.matches[0].line, 2)
  assert.match(first.matches[0].text, /한글찾기 tail/)
  assert.ok(first.matches[0].text.length <= 300)
  assert.deepEqual(first.matches[0].before, ['이전'])
  assert.deepEqual(first.matches[0].after, ['사이'])
  assert.equal(first.truncated, true)
  const second = await agent.call('search_files', {...args, cursor:first.next_cursor})
  assert.equal(second.matches[0].line, 4)
  assert.deepEqual(second.matches[0].before, ['사이'])
  assert.deepEqual(second.matches[0].after, ['끝'])
  assert.equal(second.truncated, false)
  const regex = await agent.call('search_files', {task_id, query:'한글.+ tail$', regex:true})
  assert.match(regex.matches[0].text, /한글찾기 tail/)
})

test('search detects BOM text, skips binary files, and respects restricted paths', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const task_id = (await tasks.create(dir, true, 'review', 'scan')).task_id
  const agent = await connect(t, remote(tasks))
  await agent.call('get_assignment')
  const text = '\ufeff첫 줄\r\n찾기 😀'
  writeFileSync(join(dir, 'a'), Buffer.from(text, 'utf16le'))
  writeFileSync(join(dir, 'b'), Buffer.from(text, 'utf16le').swap16())
  writeFileSync(join(dir, 'c'), text)
  writeFileSync(join(dir, 'd'), '찾기\0binary')
  writeFileSync(join(dir, 'e'), '찾기\n' + 'x'.repeat(1200000) + '\0')
  writeFileSync(join(dir, '.env'), '찾기')
  symlinkSync(join(dir,'a'), join(dir,'link'))
  const result = await agent.call('search_files', {task_id, query:'찾기'})
  assert.deepEqual(result.matches.map(m => m.path), ['a','b','c'])
  assert.ok(result.matches.every(m => m.text === '찾기 😀' && m.line === 2))
  assert.equal(result.skipped_binary, 2)
  assert.equal(result.skipped_unreadable, 0)
  assert.equal(result.scanned_files, 3)
  assert.equal(result.streamed_files, 1)
  await assert.rejects(agent.call('search_files', {task_id, query:'찾기', path:'.env'}), /Restricted/)
})

test('literal search handles a line over 8 MiB and regex skips only the oversized line', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const task_id = (await tasks.create(dir, true, 'review', 'scan')).task_id
  const agent = await connect(t, remote(tasks))
  await agent.call('get_assignment')
  const full = 'x'.repeat(8388608 - 4) + 'tail'
  writeFileSync(join(dir, 'huge'), full + '\r\n' + full + '!\ntail')
  const args = { task_id, query:'tail' }
  const plain = await agent.call('search_files', args)
  assert.deepEqual(plain.matches.map(m => m.line), [1,2,3])
  assert.ok(plain.matches.every(m => m.text.includes('tail')))
  assert.equal(plain.skipped_regex_lines, 0)
  const regex = await agent.call('search_files', {...args, regex:true})
  assert.deepEqual(regex.matches.map(m => m.line), [1,3])
  assert.equal(regex.skipped_regex_lines, 1)
})

test('an in-flight search can be cancelled while streaming one large file', async t => {
  const dir = scratch(t)
  const { searchFiles } = await import('../dist/workspace.js')
  writeFileSync(join(dir,'large'), 'log line\n'.repeat(1500000))
  const controller = new AbortController()
  const pending = searchFiles(dir, 'not found', '.', false, 50, controller.signal)
  const timer = setTimeout(() => controller.abort(), 10)
  t.after(() => clearTimeout(timer))
  await assert.rejects(pending, {name:'AbortError'})
})

test('unreadable files and directories do not hide matches from readable siblings', {
  skip: process.getuid?.() === 0,
}, async t => {
  const dir = scratch(t)
  const { chmodSync } = await import('node:fs')
  const { searchFiles } = await import('../dist/workspace.js')
  const blocked = join(dir, 'blocked')
  mkdirSync(blocked, { mode: 0o000 })
  writeFileSync(join(dir, 'unreadable'), 'needle', { mode: 0o000 })
  writeFileSync(join(dir, 'visible'), 'needle')
  let result
  try {
    result = await searchFiles(dir, 'needle')
  } finally {
    chmodSync(blocked, 0o700)
  }
  assert.deepEqual(result.matches.map(m => m.path), ['visible'])
  assert.equal(result.skipped_unreadable, 1)
  assert.equal(result.skipped_directories, 1)
})

test('sparse literal search preserves line numbers and pagination across stream boundaries', async t => {
  const dir = scratch(t)
  const { searchFiles } = await import('../dist/workspace.js')
  const data = 'x\n'.repeat(32767) + 'needle\r\n' + 'y\n'.repeat(500000) + 'needle'
  writeFileSync(join(dir, 'sample'), data)
  const first = await searchFiles(dir, 'needle', '.', false, 1)
  assert.equal(first.streamed_files, 1)
  assert.deepEqual(first.next_cursor, { path: 'sample', line: 32768 })
  const second = await searchFiles(dir, 'needle', '.', false, 1, undefined, first.next_cursor)
  assert.deepEqual(second.matches, [{ path: 'sample', line: 532769, text: 'needle' }])
  assert.equal(second.truncated, false)
})

test('UTF-16 stream decodes split surrogate pairs and CRLF without crossing files', async t => {
  const dir = scratch(t)
  const { searchFiles } = await import('../dist/workspace.js')
  const large = '\ufeff' + 'a'.repeat(32766) + '😀hit\r\n' + 'b'.repeat(600000)
  writeFileSync(join(dir, 'first'), Buffer.from(large, 'utf16le').swap16())
  writeFileSync(join(dir, 'second'), Buffer.from('header\r\nhit', 'utf16le'))
  writeFileSync(join(dir, 'third'), Buffer.from([0xff,0x33,0x68,0x69,0x74]))
  const out = await searchFiles(dir, 'hit', '.', false, 50, undefined, undefined, 1)
  assert.equal(out.skipped_binary, 1)
  assert.equal(out.streamed_files, 1)
  assert.equal(out.matches.length, 2)
  assert.match(out.matches[0].text, /😀hit$/)
  assert.deepEqual(out.matches[0].before, [])
  assert.deepEqual(out.matches[1].before, ['header'])
  assert.deepEqual(out.matches[1].after, [])
})

test('git fetch refreshes origin refs in the managed project clone', async (t) => {
  const root = scratch(t)
  const run = (cwd, ...args) =>
    execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim()
  const id = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid']
  const origin = join(root, 'origin.git')
  const project = join(root, 'project')
  run(root, 'init', '-q', '--bare', '-b', 'main', origin)
  run(root, 'clone', '-q', origin, project)
  writeFileSync(join(project, 'README.md'), 'v1\n')
  run(project, 'add', 'README.md')
  run(project, ...id, 'commit', '-qm', 'v1')
  run(project, 'push', '-q', 'origin', 'main')

  const tasks = new Tasks(join(root, 'tasks.sqlite'))
  const dev = await connect(t, developer(tasks))
  const agent = await connect(t, remote(tasks))
  const created = await dev.call('task_create', {
    assistant: 'gemini-agent',
    kind: 'review',
    workspace: project,
    instructions: 'review latest',
  })
  const clone = join(project, '.scv-withgemini', 'gemini-agent')
  assert.equal(created.task.workspace, clone)
  const initial = await agent.call('get_assignment')
  assert.equal(initial.task.id, created.task_id)
  const v1 = run(project, 'rev-parse', 'HEAD')
  assert.ok(initial.task.activity.some(line => line.endsWith('clone up to date ' + v1.slice(0, 7))))

  writeFileSync(join(project, 'README.md'), 'v2\n')
  run(project, ...id, 'commit', '-qam', 'v2')
  run(project, 'push', '-q', 'origin', 'main')
  const v2 = run(project, 'rev-parse', 'HEAD')

  await agent.call('git', { task_id: created.task_id, action: 'fetch' })
  assert.equal(run(clone, 'rev-parse', 'refs/remotes/origin/main'), v2)
  assert.notEqual(run(clone, 'rev-parse', 'HEAD'), v2)
  const status = await agent.call('git', {
    task_id: created.task_id,
    action: 'status',
  })
  assert.match(status.output, /behind 1/)

  const elsewhere = join(root, 'elsewhere.git')
  run(root, 'init', '-q', '--bare', '-b', 'main', elsewhere)
  run(clone, 'config', '--local', `url.${elsewhere}.insteadOf`, origin)
  await assert.rejects(
    agent.call('git', { task_id: created.task_id, action: 'fetch' }),
    /Untrusted clone config: url\./,
  )
  run(clone, 'config', '--local', '--unset', `url.${elsewhere}.insteadOf`)
  run(clone, 'config', '--local', 'core.sshCommand', 'touch pwned')
  await assert.rejects(
    agent.call('git', { task_id: created.task_id, action: 'fetch' }),
    /Untrusted clone config: core\.sshcommand/,
  )
  await assert.rejects(
    agent.call('git', { task_id: created.task_id, action: 'status' }),
    /Untrusted clone config: core\.sshcommand/,
  )
  run(clone, 'config', '--local', '--unset', 'core.sshCommand')
  const again = await agent.call('git', {
    task_id: created.task_id,
    action: 'fetch',
  })
  assert.doesNotMatch(again.output, /new branch/)
  assert.deepEqual(
    readdirSync(join(project, '.scv-withgemini')).sort(),
    ['.gitignore', 'gemini-agent', 'mirror.git'],
  )
  run(join(project, '.scv-withgemini', 'mirror.git'), 'config', 'core.sshCommand', 'touch pwned')
  await assert.rejects(
    agent.call('git', { task_id: created.task_id, action: 'fetch' }),
    /Untrusted mirror config: core\.sshcommand/,
  )
  run(join(project, '.scv-withgemini', 'mirror.git'), 'config', '--unset', 'core.sshCommand')

  run(clone, 'remote', 'set-url', 'origin', elsewhere)
  await assert.rejects(
    agent.call('git', { task_id: created.task_id, action: 'fetch' }),
    /origin mismatch/,
  )
  run(clone, 'remote', 'set-url', 'origin', origin)
  await agent.call('submit_result', { task_id: created.task_id, summary: 'ok' })

  writeFileSync(join(project, 'README.md'), 'v3\n')
  run(project, ...id, 'commit', '-qam', 'v3')
  run(project, 'push', '-q', 'origin', 'main')
  const v3 = run(project, 'rev-parse', 'HEAD')
  const next = await dev.call('task_create', {
    assistant: 'gemini-agent',
    kind: 'edit',
    workspace: project,
    instructions: 'next',
  })
  const accepted = await agent.call('get_assignment')
  assert.equal(accepted.task.id, next.task_id)
  assert.equal(run(clone, 'rev-parse', 'HEAD'), v3)
  assert.ok(accepted.task.activity.some((l) => l.includes('clone updated')))
  await agent.call('write_file', {
    task_id: next.task_id,
    path: 'README.md',
    content: 'local edit\n',
  })
  await agent.call('submit_result', { task_id: next.task_id, summary: 'ok' })

  writeFileSync(join(project, 'README.md'), 'v4\n')
  run(project, ...id, 'commit', '-qam', 'v4')
  run(project, 'push', '-q', 'origin', 'main')
  const kept = await dev.call('task_create', {
    assistant: 'gemini-agent',
    kind: 'review',
    workspace: project,
    instructions: 'kept',
  })
  assert.equal(run(clone, 'rev-parse', 'HEAD'), v3)
  const dirty = await agent.call('get_assignment')
  assert.equal(run(clone, 'rev-parse', 'HEAD'), v3)
  assert.ok(dirty.task.activity.some((l) => l.includes('local changes')))
  await agent.call('submit_result', { task_id: kept.task_id, summary: 'ok' })

  const exact = await dev.call('task_create', {
    assistant: 'gemini-agent',
    kind: 'review',
    workspace: project,
    workspace_exact: true,
    instructions: 'exact',
  })
  await agent.call('get_assignment')
  await assert.rejects(
    agent.call('git', { task_id: exact.task_id, action: 'fetch' }),
    /managed clone/,
  )
  await agent.call('submit_result', { task_id: exact.task_id, summary: 'ok' })
  const direct = await dev.call('task_create', {
    assistant: 'gemini-agent', kind: 'review', workspace: clone,
    workspace_exact: true, instructions: 'exact clone',
  })
  await agent.call('get_assignment')
  await assert.rejects(
    agent.call('git', { task_id: direct.task_id, action: 'fetch' }),
    /managed clone/,
  )
})

test('write preserves existing file permissions under restrictive umask', async (t) => {
  const { write } = await import('../dist/workspace.js')
  const dir = scratch(t)
  const prev = process.umask(0o077)
  t.after(() => process.umask(prev))
  const text = join(dir, 'note.txt')
  const script = join(dir, 'run.sh')
  writeFileSync(text, 'old')
  chmodSync(text, 0o644)
  writeFileSync(script, '#!/bin/sh\necho old\n')
  chmodSync(script, 0o755)
  await write(dir, 'note.txt', 'new')
  await write(dir, 'run.sh', '#!/bin/sh\necho new\n')
  assert.equal(statSync(text).mode & 0o777, 0o644)
  assert.equal(statSync(script).mode & 0o777, 0o755)
})

test('CLI rejects invalid --limit and check --timeout-secs values', async (t) => {
  const home = scratch(t)
  const dir = join(home, '.scv-withgemini')
  mkdirSync(dir, { mode: 0o700 })
  const tasks = await Tasks.open(join(dir, 'tasks.sqlite'), home)
  await tasks.create(home, true, 'review', 'one')
  await tasks.create(home, true, 'review', 'two')
  const bin = resolve('dist/index.js')
  const env = { HOME: home, PATH: process.env.PATH, SCV_AUTO_UPDATE: '0' }
  for (const bad of ['oops', '-1', '0', '1.5']) {
    const out = spawnSync(process.execPath, [bin, 'task', 'list', '--limit', bad], {
      cwd: home, env, encoding: 'utf8', timeout: 3000,
    })
    assert.equal(out.status, 1, `expected failure for --limit ${bad}`)
    assert.match(out.stderr, /Invalid --limit/)
  }
  const chk = spawnSync(process.execPath, [
    bin, 'check', 'set', '--workspace', home, '--name', 't', '--timeout-secs', '1s', '--', 'echo', 'ok',
  ], { cwd: home, env, encoding: 'utf8', timeout: 3000 })
  assert.equal(chk.status, 1)
  assert.match(chk.stderr, /Invalid --timeout-secs/)
})

test('result_head does not split surrogate pairs at the 300-character boundary', async (t) => {
  const dir = scratch(t)
  const tasks = await Tasks.open(':memory:', dir)
  await tasks.create(dir, true, 'review', 'emoji')
  const claimed = await tasks.claim()
  const job = tasks.info(claimed.task.id)
  job.result = { summary: 'a'.repeat(299) + '😀' + 'end' }
  job.state = 'completed'
  tasks.save(job, 'completed')
  const listed = tasks.list(undefined, 10, true).find((x) => x.id === job.id)
  assert.equal(listed.result_head.isWellFormed(), true)
  assert.equal(listed.result_head, 'a'.repeat(299))
})
