import { spawnSync } from 'node:child_process'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { login, gmail } from '../dist/gmail.js'
import { runCli } from '../dist/cli.js'
import { Tasks } from '../dist/tasks.js'

test('desktop OAuth, offline refresh and Gmail delivery without task content', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gmail-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'client.json')
  writeFileSync(
    path,
    JSON.stringify({
      installed: { client_id: 'test', client_secret: 'fixture' },
    }),
  )
  assert.equal(gmail(dir), undefined)
  await assert.rejects(login(dir, path, 'a@example.com\r\nBcc: b@example.com'))
  const local = globalThis.fetch
  let challenge,
    callback,
    fail = false
  const sent = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      const fields = Object.fromEntries(init.body)
      if (fields.grant_type === 'authorization_code') {
        assert.equal(fields.code, 'test-code')
        assert.equal(
          createHash('sha256').update(fields.code_verifier).digest('base64url'),
          challenge,
        )
        return Response.json({ refresh_token: 'fixture-refresh' })
      }
      assert.equal(fields.refresh_token, 'fixture-refresh')
      assert.equal(fields.grant_type, 'refresh_token')
      return Response.json({ access_token: 'fixture-access' })
    }
    assert.equal(
      url,
      'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
    )
    assert.equal(init.headers.Authorization, 'Bearer fixture-access')
    sent.push(Buffer.from(JSON.parse(init.body).raw, 'base64url').toString())
    return fail
      ? new Response(null, { status: 403 })
      : Response.json({ id: 'sent' })
  })
  const auth = login(dir, path, 'receiver@example.com', (address) => {
    const params = new URL(address).searchParams
    assert.equal(
      params.get('scope'),
      'https://www.googleapis.com/auth/gmail.send',
    )
    challenge = params.get('code_challenge')
    const redirect = params.get('redirect_uri')
    callback = (async () => {
      assert.equal(
        (await local(redirect + '?state=wrong&code=bad')).status,
        400,
      )
      assert.equal(
        (
          await local(
            redirect + '?state=' + params.get('state') + '&code=test-code',
          )
        ).status,
        200,
      )
    })()
  })
  await auth
  await callback
  assert.equal(statSync(join(dir, 'gmail.json')).mode & 0o777, 0o600)
  assert.equal(sent.length, 0)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const tasks = new Tasks(':memory:', gmail(dir))
  const { task_id } = await tasks.create(dir, true, 'review', 'PRIVATE TASK')
  await tasks.drain()
  assert.equal(tasks.get(task_id).state, 'wake_delivered')
  assert.match(
    sent[0],
    /^To: receiver@example.com\r\nSubject: SCV Gemini wake \[[a-f0-9]{6}\]\r\n/,
  )
  assert.ok(!sent[0].includes('PRIVATE TASK') && !sent[0].includes(dir))
  now += 15000
  fail = true
  tasks.wake(tasks.get(task_id))
  await tasks.drain()
  assert.equal(tasks.get(task_id).state, 'wake_failed')
  assert.equal(sent.length, 2)
  const db = new Tasks(join(dir, 'tasks.sqlite'))
  const job = await db.create(process.cwd(), true, 'edit', 'test')
  now += 15000
  assert.equal(await runCli(dir, ['task', 'wake', job.task_id]), 2)
  assert.equal(db.get(job.task_id).state, 'wake_failed')
  fail = false
  await db.claim()
  now += 15000
  assert.equal(await runCli(dir, ['task', 'send', job.task_id, 'update']), 0)
  assert.match(db.get(job.task_id).activity.at(-1), /wake_delivered/)
  assert.equal(db.get(job.task_id).state, 'accepted')
})

test('missing client JSON explains setup and retry without starting OAuth', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gmail-cli-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cli = spawnSync(
    process.execPath,
    [
      join(process.cwd(), 'dist/index.js'),
      'gmail-login',
      'client.json',
      'receiver@example.com',
    ],
    { cwd: dir, env: { HOME: dir }, encoding: 'utf8', timeout: 5000 },
  )
  assert.equal(cli.status, 1)
  assert.equal(cli.stdout, '')
  assert.ok(cli.stderr.includes(join(dir, 'client.json')))
  assert.match(cli.stderr, /gmail\.googleapis\.com/)
  assert.match(cli.stderr, /데스크톱 앱/)
  assert.match(cli.stderr, /scv-withgemini gmail-login .*receiver@example\.com/)
  assert.doesNotMatch(cli.stderr, /ENOENT|accounts\.google\.com/)
})

test('gmail-setup enables Gmail API via gcloud and prints project-scoped console URLs', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gmail-setup-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const log = join(dir, 'gcloud.log')
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'gcloud'),
    `#!/bin/sh
echo "$*" >> "${log}"
`,
    { mode: 0o700 },
  )
  const cli = spawnSync(
    process.execPath,
    [join(process.cwd(), 'dist/index.js'), 'gmail-setup', 'demo-project-1'],
    {
      cwd: dir,
      env: { HOME: dir, PATH: bin },
      encoding: 'utf8',
      timeout: 5000,
    },
  )
  assert.equal(cli.status, 0, cli.stderr)
  assert.match(
    cli.stdout,
    /https:\/\/console\.cloud\.google\.com\/auth\/overview\?project=demo-project-1/,
  )
  assert.match(
    cli.stdout,
    /https:\/\/console\.cloud\.google\.com\/auth\/clients\?project=demo-project-1/,
  )
  assert.match(cli.stdout, /scv-withgemini gmail-login/)
  const calls = readFileSync(log, 'utf8').trim().split('\n')
  assert.deepEqual(calls, [
    'config set project demo-project-1',
    'services enable gmail.googleapis.com --project demo-project-1',
  ])

  const badId = spawnSync(
    process.execPath,
    [join(process.cwd(), 'dist/index.js'), 'gmail-setup', '--bad'],
    {
      cwd: dir,
      env: { HOME: dir, PATH: bin },
      encoding: 'utf8',
      timeout: 5000,
    },
  )
  assert.equal(badId.status, 1)
  assert.match(badId.stderr, /Invalid Google Cloud project ID/)

  const emptyBin = join(dir, 'empty')
  mkdirSync(emptyBin)
  const missing = spawnSync(
    process.execPath,
    [join(process.cwd(), 'dist/index.js'), 'gmail-setup', 'demo-project-1'],
    {
      cwd: dir,
      env: { HOME: dir, PATH: emptyBin },
      encoding: 'utf8',
      timeout: 5000,
    },
  )
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /gcloud CLI/)
  assert.match(missing.stderr, /gmail\.googleapis\.com/)
})

test('shutdown cancels a stalled Gmail request and records the failed wake', { timeout: 5000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gmail-drain-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'gmail.json'), JSON.stringify({
    client_id: 'fixture', client_secret: 'fixture', refresh_token: 'fixture',
    to: 'user@example.com',
  }), { mode: 0o600 })
  let aborted = false
  t.mock.method(globalThis, 'fetch', async (_, { signal }) =>
    new Promise((_, reject) => signal.addEventListener('abort', () => {
      aborted = true
      reject(signal.reason)
    }, { once: true })),
  )
  const tasks = new Tasks(':memory:', gmail(dir))
  const { task_id } = await tasks.create(dir, true, 'review', 'wait')
  await tasks.drain()
  assert.equal(aborted, true)
  assert.equal(tasks.get(task_id).state, 'wake_failed')
})

function fixtureMailbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-mail-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'gmail.json'), JSON.stringify({
    client_id: 'fixture', client_secret: 'fixture', refresh_token: 'fixture',
    to: 'test@example.com',
  }), { mode: 0o600 })
  return dir
}

test('concurrent task notifications share one Gmail send and settle each job', async t => {
  const dir = fixtureMailbox(t)
  let sends = 0
  t.mock.method(globalThis, 'fetch', async url => url.endsWith('/token')
    ? Response.json({access_token: 'fixture'})
    : Response.json({id: String(++sends)}))
  const tasks = new Tasks(':memory:', gmail(dir))
  const jobs = await Promise.all(['a', 'b', 'c'].map(text => tasks.create(dir, true, 'review', text)))
  await tasks.drain()
  assert.equal(sends, 1)
  for (const job of jobs) assert.equal(tasks.status(job.task_id).state, 'wake_delivered')
})

test('Gmail retries explicit throttling once and never retries ambiguous delivery', async t => {
  const dir = fixtureMailbox(t)
  const send = gmail(dir)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const responses = [429, 200, 403, 403, 500, 0]
  let count = 0
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/token')) return Response.json({access_token:'fixture'})
    now += 15000
    const status = responses[count++]
    if (!status) throw Error('connection lost')
    if (status === 200) return Response.json({id:'ok'})
    return Response.json({error:{errors:[{reason:'userRateLimitExceeded'}]}}, {status})
  })
  await send()
  assert.equal(count, 2)
  await assert.rejects(send(), /403/)
  assert.equal(count, 4)
  await assert.rejects(send(), /500/)
  assert.equal(count, 5)
  await assert.rejects(send(), /connection lost/)
  assert.equal(count, 6)
})

test('independent Gmail senders share recipient spacing and waiting is cancellable', async t => {
  const dir = fixtureMailbox(t)
  let sends = 0
  t.mock.method(globalThis, 'fetch', async url => url.endsWith('/token')
    ? Response.json({access_token: 'fixture'})
    : Response.json({id: String(++sends)}))
  await gmail(dir)()
  await assert.rejects(gmail(dir)(AbortSignal.timeout(150)), {name:'AbortError'})
  assert.equal(sends, 1)
})

test('Gmail enforces 15 seconds across recipient changes', async t => {
  const dir = fixtureMailbox(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const attempts = []
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/token')) return Response.json({access_token: 'fixture'})
    attempts.push(now)
    return Response.json({id: 'ok'})
  })
  await gmail(dir)()
  const path = join(dir, 'gmail.json')
  writeFileSync(path, readFileSync(path, 'utf8').replace('test@', 'other@'))
  now += 14999
  await assert.rejects(gmail(dir)(AbortSignal.timeout(150)), {name: 'AbortError'})
  assert.equal(attempts.length, 1)
  now++
  await gmail(dir)()
  assert.deepEqual(attempts, [now - 15000, now])
})
