import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { quickTunnel } from '../dist/tunnel.js'

test('only use the Quick Tunnel hostname printed by cloudflared', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'quick-'))
  const path = process.env.PATH
  const controller = new AbortController()
  t.after(async () => {
    controller.abort()
    process.env.PATH = path
    await rm(dir, { recursive: true })
  })
  process.env.PATH = dir
  await writeFile(
    join(dir, 'cloudflared'),
    `#!/bin/sh
[ "$*" = 'tunnel --no-autoupdate --url http://127.0.0.1:9123' ] || exit 2
echo 'https://bad.trycloudflare.com.example.org' >&2
echo '| https://test-123.trycloudflare.com |' >&2
exec /bin/sleep 5
`,
    { mode: 0o700 },
  )
  assert.equal(
    await quickTunnel(9123, controller.signal, assert.fail),
    'https://test-123.trycloudflare.com',
  )
})

test('abort reaps a tunnel that ignores graceful termination', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'quick-'))
  const path = process.env.PATH
  const controller = new AbortController()
  t.after(async () => {
    controller.abort()
    process.env.PATH = path
    await rm(dir, { recursive: true })
  })
  process.env.PATH = dir
  await writeFile(join(dir, 'cloudflared'), `#!/bin/sh
trap '' TERM
echo "https://$$.trycloudflare.com"
exec /bin/sleep 3
`, { mode: 0o700 })
  const url = await quickTunnel(9123, controller.signal, assert.fail)
  const pid = Number(new URL(url).hostname.split('.')[0])
  controller.abort()
  await new Promise(resolve => setTimeout(resolve, 900))
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

test('tunnel-setup creates named tunnel, routes DNS, writes config, and prints branding URLs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tunnel-setup-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cfDir = join(dir, '.cloudflared')
  mkdirSync(cfDir)
  writeFileSync(join(cfDir, 'cert.pem'), 'dummy-cert')
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const log = join(dir, 'cf.log')
  writeFileSync(
    join(bin, 'cloudflared'),
    `#!/bin/sh
echo "$*" >> "${log}"
if [ "$1" = "tunnel" ] && [ "$2" = "list" ]; then
  echo '[]'
elif [ "$1" = "tunnel" ] && [ "$2" = "create" ]; then
  echo "Created tunnel $3 with id 11111111-2222-3333-4444-555555555555"
fi
`,
    { mode: 0o700 },
  )
  const cli = spawnSync(
    process.execPath,
    [join(process.cwd(), 'dist/index.js'), 'tunnel-setup', 'gemini.example.com', '--branding'],
    { cwd: dir, env: { HOME: dir, PATH: bin }, encoding: 'utf8', timeout: 5000 },
  )
  assert.equal(cli.status, 0, cli.stderr)
  assert.match(cli.stdout, /GEMINI_PUBLIC_ORIGIN=https:\/\/gemini\.example\.com/)
  assert.match(cli.stdout, /https:\/\/gemini\.example\.com\/privacy/)
  assert.match(cli.stdout, /https:\/\/gemini\.example\.com\/terms/)
  assert.deepEqual(
    JSON.parse(readFileSync(join(dir, '.scv-withgemini/branding.json'), 'utf8')),
    { enabled: true },
  )
  const calls = readFileSync(log, 'utf8').trim().split('\n')
  assert.deepEqual(calls, [
    'tunnel list -o json',
    'tunnel create scv-withgemini',
    'tunnel route dns scv-withgemini gemini.example.com',
  ])
  const noBranding = spawnSync(
    process.execPath,
    [join(process.cwd(), 'dist/index.js'), 'tunnel-setup', 'gemini.example.com', '--no-branding'],
    { cwd: dir, env: { HOME: dir, PATH: bin }, encoding: 'utf8', timeout: 5000 },
  )
  assert.equal(noBranding.status, 0, noBranding.stderr)
  assert.doesNotMatch(noBranding.stdout, /\/privacy/)
  assert.deepEqual(
    JSON.parse(readFileSync(join(dir, '.scv-withgemini/branding.json'), 'utf8')),
    { enabled: false },
  )
  const yaml = readFileSync(join(cfDir, 'scv-withgemini.yml'), 'utf8')
  assert.match(yaml, /tunnel: 11111111-2222-3333-4444-555555555555/)
  assert.match(yaml, /hostname: gemini\.example\.com/)
  assert.match(yaml, /service: http:\/\/127\.0\.0\.1:18787/)
})
