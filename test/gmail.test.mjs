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
  const tasks = new Tasks(':memory:', gmail(dir))
  const { task_id } = tasks.create(dir, true, 'review', 'PRIVATE TASK')
  await new Promise(setImmediate)
  assert.equal(tasks.get(task_id).state, 'wake_delivered')
  assert.match(
    sent[0],
    /^To: receiver@example.com\r\nSubject: SCV Gemini wake\r\n/,
  )
  assert.ok(!sent[0].includes('PRIVATE TASK') && !sent[0].includes(dir))
  fail = true
  tasks.wake(tasks.get(task_id))
  await new Promise(setImmediate)
  assert.equal(tasks.get(task_id).state, 'wake_failed')
  assert.equal(sent.length, 2)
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
