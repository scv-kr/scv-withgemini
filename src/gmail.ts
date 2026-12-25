import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { retryBusy } from './tasks.js'

const scope = 'https://www.googleapis.com/auth/gmail.send'
const client = z.object({
  client_id: z.string().min(1),
  client_secret: z.string().min(1),
})
const settings = client.extend({
  refresh_token: z.string().min(1),
  to: z.email(),
})
const random = () => randomBytes(32).toString('base64url')
const filename = (dir: string) => join(dir, 'gmail.json')
const projectId = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/

export function setup(project?: string) {
  if (project !== undefined && !projectId.test(project))
    throw Error('Invalid Google Cloud project ID: ' + project)
  const run = (args: string[]) => {
    try {
      return execFileSync('gcloud', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60000,
      }).trim()
    } catch (error) {
      const err = error as NodeJS.ErrnoException & { stderr?: string }
      if (err.code === 'ENOENT')
        throw Error(`gcloud CLI를 찾을 수 없습니다.
gcloud를 설치하거나 웹 콘솔에서 직접 설정하세요.

1. Gmail API 사용 설정 (대상 Gmail 계정으로 로그인 후 기존 또는 신규 프로젝트 선택):
   https://console.cloud.google.com/apis/library/gmail.googleapis.com
2. OAuth 동의 화면 설정 (사용자 유형은 [외부(External)] 선택, 테스트 사용자에 발신 Gmail 계정 추가 필수):
   https://console.cloud.google.com/auth/overview
3. 데스크톱 앱 OAuth 클라이언트 생성 후 JSON 다운로드:
   https://console.cloud.google.com/auth/clients`)
      const detail = err.stderr?.trim() || err.message
      throw Error('gcloud command failed: ' + detail)
    }
  }
  let active = project
  if (active) {
    run(['config', 'set', 'project', active])
  } else {
    active = run(['config', 'get-value', 'project'])
    if (!active || active === '(unset)')
      throw Error(
        'Active gcloud project is not set. Run `gcloud auth login` and pass a project ID: scv-withgemini gmail-setup <PROJECT_ID>',
      )
    if (!projectId.test(active))
      throw Error('Invalid active Google Cloud project ID: ' + active)
  }
  run(['services', 'enable', 'gmail.googleapis.com', '--project', active])
  const q = '?project=' + encodeURIComponent(active)
  return `Gmail API enabled for project ${active}.

Google does not provide a CLI to configure the OAuth consent screen or download Desktop OAuth client JSON. Complete these two one-time steps in the browser:

1. OAuth consent screen (select External user type, add the sender Gmail account as a test user, or publish to Production to avoid 7-day refresh token expiry — with GEMINI_PUBLIC_ORIGIN set, /, /privacy, and /terms are served automatically):
   https://console.cloud.google.com/auth/overview${q}
2. Create a Desktop app OAuth client and click Download JSON:
   https://console.cloud.google.com/auth/clients${q}

Then authorize locally:
scv-withgemini gmail-login /absolute/path/to/client_secret.json receiver@example.com`
}

async function token(fields: Record<string, string>, signal?: AbortSignal) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams(fields),
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
  })
  if (!response.ok)
    throw Error(
      'Google OAuth failed (' + response.status + '). Run gmail-login again.',
    )
  return response.json()
}

export async function login(
  dir: string,
  path: string,
  to: string,
  show = (url: string) => console.error(url),
) {
  if (!z.email().safeParse(to).success)
    throw Error('Expected one recipient email address')
  let source: string
  try {
    source = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    throw Error(`Google OAuth 클라이언트 JSON 파일을 찾을 수 없습니다.
확인한 경로: ${resolve(path)}

이미 다운로드했다면 아래 명령에 실제 파일 경로를 넣어 주세요.
아직 파일이 없다면 다음 순서로 발급받으세요.

1. Google Cloud에서 대상 Gmail 계정으로 로그인한 뒤 기존 프로젝트를 선택하거나 신규 프로젝트를 만들고 Gmail API를 사용 설정합니다.
   https://console.cloud.google.com/apis/library/gmail.googleapis.com
2. OAuth 동의 화면을 설정합니다. 사용자 유형에서 [외부(External)]를 선택하고, 테스트 사용자에 발신 Gmail 계정(${to})을 반드시 추가해야 권한을 획득할 수 있습니다.
   https://console.cloud.google.com/auth/overview
3. 클라이언트 만들기 → 데스크톱 앱을 선택하고 JSON을 다운로드합니다.
   https://console.cloud.google.com/auth/clients

공개 저장소 밖에 파일을 보관하세요. WSL에서 Windows 다운로드 폴더를 사용하는 경우의 예시입니다.
scv-withgemini gmail-login "/mnt/c/Users/사용자명/Downloads/client_secret_실제파일명.json" '${to.replaceAll("'", "'\\''")}'`)
  }
  const parsed = z.object({ installed: client }).safeParse(JSON.parse(source))
  if (!parsed.success)
    throw Error('Expected a Google Desktop app OAuth client JSON')
  const credentials = parsed.data.installed
  const state = random(),
    verifier = random()
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string')
      throw Error('No local callback')
    const redirect_uri = 'http://127.0.0.1:' + address.port + '/'
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth')
    url.search = new URLSearchParams({
      client_id: credentials.client_id,
      redirect_uri,
      state,
      scope,
      response_type: 'code',
      access_type: 'offline',
      prompt: 'consent',
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString()
    const expiry = new AbortController()
    const timer = setTimeout(() => expiry.abort(), 300000)
    const code = await new Promise<string>((resolve, reject) => {
      let settled = false
      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        fn()
      }
      expiry.signal.addEventListener('abort', () => finish(() => reject(Error('Login expired'))), {
        once: true,
      })
      server.on('request', (req, res) => {
        if (settled) {
          res.writeHead(409).end('Already handled')
          return
        }
        const rawUrl = req.url ?? ''
        const qIndex = rawUrl.indexOf('?')
        const callback = new URL(redirect_uri)
        callback.search = qIndex >= 0 ? rawUrl.slice(qIndex + 1) : ''
        if (
          req.method !== 'GET' ||
          req.headers.host !== callback.host ||
          !rawUrl.startsWith('/?') ||
          callback.searchParams.get('state') !== state
        ) {
          res.writeHead(400).end('Invalid request')
          return
        }
        const value = callback.searchParams.get('code')
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.end('Return to the terminal to check authorization.')
        if (value) finish(() => resolve(value))
        else finish(() => reject(Error('Consent denied')))
      })
      show(url.href)
    }).finally(() => clearTimeout(timer))
    const grant = await token({
      ...credentials,
      code,
      code_verifier: verifier,
      redirect_uri,
      grant_type: 'authorization_code',
    })
    const config = settings.safeParse({
      ...credentials,
      to,
      refresh_token: grant.refresh_token,
    })
    if (!config.success) throw Error('Google did not issue an offline grant')
    const tmp = filename(dir) + '.' + random()
    try {
      writeFileSync(tmp, JSON.stringify(config.data), { mode: 0o600, flag: 'wx' })
      renameSync(tmp, filename(dir))
    } catch (error) {
      rmSync(tmp, { force: true })
      throw error
    }
  } finally {
    server.close()
    server.closeIdleConnections()
  }
}

const sendInterval = 15000

async function reserveSend(dir: string, target: string, signal?: AbortSignal) {
  const db = new DatabaseSync(join(dir, 'wake.sqlite'))
  try {
    await retryBusy(() => db.exec(
      'CREATE TABLE IF NOT EXISTS attempts(target TEXT PRIMARY KEY, at INTEGER NOT NULL)',
    ), signal)
    for (;;) {
      const wait = await retryBusy(() => {
        const now = Date.now()
        const result = db.prepare(`INSERT INTO attempts
          SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM attempts WHERE at>?)
          ON CONFLICT(target) DO UPDATE SET at=excluded.at`)
          .run(target, now, now - sendInterval)
        if (result.changes) return 0
        const row = db.prepare('SELECT MAX(at) AS at FROM attempts').get()!
        return Math.max(1, Number(row.at) + sendInterval - now)
      }, signal)
      if (!wait) return
      await delay(wait, undefined, { signal })
    }
  } finally {
    db.close()
  }
}

async function limited(response: Response) {
  if (response.status === 429) return true
  if (response.status !== 403) return false
  const body = await response.json().catch(() => null)
  const errors = body?.error?.errors
  return Array.isArray(errors) && errors.some(
    item => item?.reason === 'rateLimitExceeded' || item?.reason === 'userRateLimitExceeded',
  )
}

export function gmail(dir: string) {
  const path = filename(dir)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isFile() || stat.mode & 0o077)
    throw Error('Expected private gmail.json')
  const config = settings.safeParse(JSON.parse(readFileSync(path, 'utf8')))
  if (!config.success) throw Error('Invalid Gmail settings')
  const { to, ...credentials } = config.data
  const buildRaw = () =>
    Buffer.from(
      [
        'To: ' + to,
        'Subject: SCV Gemini wake [' + randomBytes(3).toString('hex') + ']',
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=UTF-8',
        '',
        'New Gemini work is waiting. Call get_assignment.',
        '',
      ].join('\r\n'),
    ).toString('base64url')
  const target = createHash('sha256').update(to.toLowerCase()).digest('hex')
  async function send(signal?: AbortSignal) {
    const grant = await token({ ...credentials, grant_type: 'refresh_token' }, signal)
    if (typeof grant.access_token !== 'string' || !grant.access_token)
      throw Error('Missing Gmail access token')
    const raw = buildRaw()
    for (let attempt = 0; ; attempt++) {
      await reserveSend(dir, target, signal)
      const timeout = AbortSignal.timeout(20000)
      const response = await fetch(
        'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
        {
          method: 'POST',
          redirect: 'error',
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          headers: {
            Authorization: 'Bearer ' + grant.access_token,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ raw }),
        },
      )
      if (response.ok && (await response.json().catch(() => null))?.id) return
      const retry = attempt === 0 && await limited(response)
      if (!response.bodyUsed) await response.body?.cancel()
      if (!retry) throw Error('Gmail send failed (' + response.status + ')')
    }
  }
  let pending: Promise<void> | undefined
  function notify(signal?: AbortSignal) {
    return pending ??= delay(35, undefined, { signal })
      .finally(() => { pending = undefined })
      .then(() => send(signal))
  }
  return Object.assign(notify, { target })
}
