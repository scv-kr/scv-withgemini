import express from 'express'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js'
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js'
import {
  InvalidGrantError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js'
import type {
  OAuthServerProvider,
  AuthorizationParams,
} from '@modelcontextprotocol/sdk/server/auth/provider.js'
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js'
import { remote } from './mcp.js'
import type { Tasks } from './tasks.js'

export const nonce = () => randomBytes(32).toString('base64url')
const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (ch) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!,
  )
function sameSecret(a: unknown, b: string): boolean {
  if (typeof a !== 'string') return false
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}
export type AppOptions = {
  signal?: AbortSignal
  allowShell?: boolean
  allowChecks?: boolean
  lockRegistration?: boolean
  branding?: boolean
  onAudit?: (line: string) => void
}
export function publicOrigin(raw: string) {
  const url = new URL(raw)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw Error('GEMINI_PUBLIC_ORIGIN must be an https origin without path')
  return url.origin
}
type StoredGrant = {
  client: string
  params: Omit<AuthorizationParams, 'resource'> & { resource?: string }
  until: number
}
export function application(
  origin: string,
  key: string,
  tasks: Tasks,
  oauthFile?: string,
  options: boolean | AppOptions = {},
) {
  const opts: AppOptions =
    typeof options === 'boolean' ? { allowShell: options } : options
  const audit = (event: string, detail = '') => {
    const line = `[audit] ${new Date().toISOString()} ${event}${detail ? ' ' + detail : ''}`
    if (opts.onAudit) opts.onAudit(line)
    else console.error(line)
  }
  const app = express()
  app.disable('x-powered-by')
  const resource = new URL('/mcp', origin)
  const clients = new Map<string, OAuthClientInformationFull>()
  type Grant = { client: string; params: AuthorizationParams; until: number }
  const pending = new Map<string, Grant>()
  const codes = new Map<string, Grant>()
  const tokens = new Map<string, Grant>()
  const approveHits: number[] = []
  const grant = (store: Map<string, Grant>, id: string, client: string) => {
    const g = store.get(id)
    if (!g || g.client !== client || g.until < Date.now())
      throw new InvalidGrantError('Invalid grant')
    return g
  }
  const refresh = new Map<string, Grant>()
  const restore = ({ client, until, params: { resource: r, ...rest } }: StoredGrant): Grant => ({
    client,
    until,
    params: r ? { ...rest, resource: new URL(r) } : rest,
  })
  const serialize = ({ client, until, params: { resource: r, ...rest } }: Grant): StoredGrant => ({
    client,
    until,
    params: r ? { ...rest, resource: r.href } : rest,
  })
  if (oauthFile) {
    const stat = lstatSync(oauthFile, { throwIfNoEntry: false })
    if (stat) {
      if (!stat.isFile() || stat.mode & 0o077)
        throw Error('Expected private oauth.json')
      const saved = JSON.parse(readFileSync(oauthFile, 'utf8')) as {
        origin?: string
        clients?: [string, OAuthClientInformationFull][]
        tokens?: [string, StoredGrant][]
        refresh?: [string, StoredGrant][]
      }
      if (saved.origin === origin) {
        const now = Date.now()
        for (const [k, v] of saved.clients ?? []) clients.set(k, v)
        for (const [k, v] of saved.tokens ?? [])
          if (v.until >= now) tokens.set(k, restore(v))
        for (const [k, v] of saved.refresh ?? [])
          if (v.until >= now) refresh.set(k, restore(v))
      }
    }
  }
  function persist() {
    if (!oauthFile) return
    const now = Date.now()
    for (const [k, v] of tokens) if (v.until < now) tokens.delete(k)
    for (const [k, v] of refresh) if (v.until < now) refresh.delete(k)
    const tmp = oauthFile + '.' + nonce()
    try {
      writeFileSync(
        tmp,
        JSON.stringify({
          origin,
          clients: [...clients.entries()],
          tokens: [...tokens.entries()].map(([k, v]) => [k, serialize(v)]),
          refresh: [...refresh.entries()].map(([k, v]) => [k, serialize(v)]),
        }),
        { mode: 0o600, flag: 'wx' },
      )
      renameSync(tmp, oauthFile)
    } catch (error) {
      rmSync(tmp, { force: true })
      throw error
    }
  }
  function issue(g: Grant) {
    const access_token = nonce()
    const refresh_token = nonce()
    const now = Date.now()
    for (const [k, v] of tokens) if (v.until < now) tokens.delete(k)
    for (const [k, v] of refresh) if (v.until < now) refresh.delete(k)
    while (tokens.size >= 1000) tokens.delete(tokens.keys().next().value!)
    while (refresh.size >= 1000) refresh.delete(refresh.keys().next().value!)
    tokens.set(access_token, { ...g, until: now + 3600000 })
    refresh.set(refresh_token, { ...g, until: now + 30 * 86400000 })
    persist()
    return {
      token_type: 'Bearer',
      access_token,
      refresh_token,
      expires_in: 3600,
    }
  }
  const provider: OAuthServerProvider = {
    clientsStore: {
      getClient: (id) => clients.get(id),
      registerClient(data) {
        if (opts.lockRegistration) {
          audit('register.blocked', 'locked')
          throw new InvalidGrantError('Client registration locked')
        }
        if (clients.size >= 500) {
          audit('register.blocked', 'limit')
          throw new InvalidGrantError('Invalid grant')
        }
        const client = { ...data, client_id: nonce() }
        clients.set(client.client_id, client)
        persist()
        audit('register.ok', `client=${client.client_id.slice(0, 8)}`)
        return client
      },
    },
    async authorize(client, params, res) {
      if (params.resource && params.resource.href !== resource.href)
        throw new InvalidGrantError('Invalid grant')
      const redirect = new URL(params.redirectUri)
      if (
        redirect.protocol !== 'https:' ||
        redirect.username ||
        redirect.password
      )
        throw new InvalidGrantError('Invalid grant')
      const id = nonce()
      const now = Date.now()
      for (const [k, v] of pending) if (v.until < now) pending.delete(k)
      while (pending.size >= 500) pending.delete(pending.keys().next().value!)
      pending.set(id, {
        client: client.client_id,
        params,
        until: now + 300000,
      })
      res.set({
        'Content-Security-Policy':
          "default-src 'none'; form-action 'self' https:; frame-ancestors 'none'",
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      })
      res.send(
        `<h1>Approve Gemini workspace access</h1><p>Only approve a Gemini connection you started. Verify this callback host: <strong>${escapeHtml(redirect.hostname)}</strong></p><form method="post" action="/approve"><input type="hidden" name="id" value="${escapeHtml(id)}"><input type="password" name="key" required autocomplete="off"><button>Approve</button></form>`,
      )
    },
    async challengeForAuthorizationCode(client, code) {
      return grant(codes, code, client.client_id).params.codeChallenge
    },
    async exchangeAuthorizationCode(
      client,
      code,
      _verifier,
      redirect,
      audience,
    ) {
      const g = grant(codes, code, client.client_id)
      codes.delete(code)
      if (
        redirect !== g.params.redirectUri ||
        (audience && audience.href !== resource.href)
      )
        throw new InvalidGrantError('Invalid grant')
      return issue(g)
    },
    async exchangeRefreshToken(client, token, scopes, audience) {
      let g: Grant
      try {
        g = grant(refresh, token, client.client_id)
      } catch (err) {
        audit('token.refresh_denied', `client=${client.client_id.slice(0, 8)}`)
        throw err
      }
      if (
        (audience && audience.href !== resource.href) ||
        scopes?.some((s) => !g.params.scopes?.includes(s))
      ) {
        audit('token.refresh_denied', `client=${client.client_id.slice(0, 8)}`)
        throw new InvalidGrantError('Invalid grant')
      }
      refresh.delete(token)
      return issue(g)
    },
    async verifyAccessToken(token) {
      const g = tokens.get(token)
      if (!g || g.until < Date.now())
        throw new InvalidTokenError('Invalid token')
      return {
        token,
        clientId: g.client,
        scopes: g.params.scopes ?? [],
        expiresAt: Math.floor(g.until / 1000),
        resource,
      }
    },
  }
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: new URL(origin),
      resourceServerUrl: resource,
    }),
  )
  app.post(
    '/approve',
    express.urlencoded({ extended: false, limit: '2kb' }),
    (req, res) => {
      res.set('Cache-Control', 'no-store')
      const now = Date.now()
      for (const [k, v] of codes) if (v.until < now) codes.delete(k)
      while (approveHits.length && approveHits[0] < now - 300000)
        approveHits.shift()
      if (approveHits.length >= 10) {
        audit('approve.rate_limited')
        res.sendStatus(429)
        return
      }
      const g = pending.get(req.body?.id)
      if (!g || g.until < now || !sameSecret(req.body?.key, key)) {
        approveHits.push(now)
        audit('approve.denied')
        res.sendStatus(403)
        return
      }
      pending.delete(req.body.id)
      const code = nonce()
      for (const [k, v] of codes) if (v.until < now) codes.delete(k)
      while (codes.size >= 500) codes.delete(codes.keys().next().value!)
      codes.set(code, { ...g, until: now + 60000 })
      const url = new URL(g.params.redirectUri)
      url.searchParams.set('code', code)
      if (g.params.state) url.searchParams.set('state', g.params.state)
      audit('approve.ok', `host=${url.hostname}`)
      res.redirect(303, url.href)
    },
  )
  app.post(
    '/mcp',
    (req, res, next) => {
      res.on('finish', () => {
        if (res.statusCode === 401 || res.statusCode === 403)
          audit('mcp.auth_failed', `status=${res.statusCode}`)
      })
      next()
    },
    requireBearerAuth({
      verifier: provider,
      expectedResource: resource,
      resourceMetadataUrl: origin + '/.well-known/oauth-protected-resource/mcp',
    }),
    express.json({ limit: '1mb' }),
    async (req, res) => {
      const method =
        typeof req.body?.method === 'string' ? req.body.method : 'unknown'
      const tool =
        method === 'tools/call' && typeof req.body?.params?.name === 'string'
          ? ` tool=${req.body.params.name}`
          : ''
      audit('mcp.request', `method=${method}${tool}`)
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      })
      const disconnected = new AbortController()
      const server = remote(tasks, {
        signal: opts.signal
          ? AbortSignal.any([opts.signal, disconnected.signal])
          : disconnected.signal,
        allowShell: opts.allowShell,
        allowChecks: opts.allowChecks,
      })
      res.once('close', () => {
        disconnected.abort()
        void server.close().catch(() => {})
      })
      await server.connect(transport)
      await transport.handleRequest(req, res, req.body)
    },
  )
  app.all('/mcp', (_req, res) => res.set('Allow', 'POST').sendStatus(405))
  if (opts.branding) {
    const page = (title: string, body: string) =>
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} - scv-withgemini</title><style>body{font-family:system-ui,sans-serif;max-width:720px;margin:2rem auto;padding:0 1rem;line-height:1.6;color:#222}a{color:#0b57d0}nav{margin-top:1.5rem;padding-top:1rem;border-top:1px solid #ddd}</style></head><body>${body}<nav><a href="/">Home</a> · <a href="/privacy">Privacy Policy</a> · <a href="/terms">Terms of Service</a></nav></body></html>`
    app.get('/', (_req, res) => {
      res.set('X-Content-Type-Options', 'nosniff').type('html').send(
        page(
          'Home',
          `<h1>scv-withgemini</h1>
<p>scv-withgemini is a self-hosted, single-user developer tool that connects a local MCP client with Gemini. Optional Gmail integration uses the <code>gmail.send</code> scope solely to send a fixed notification email to the owner's configured address when a local task is queued.</p>
<p>scv-withgemini는 로컬 MCP 클라이언트와 Gemini를 연결하는 1인용 셀프호스팅 개발 도구입니다. 선택 사항인 Gmail 연동은 작업 대기 시 소유자가 지정한 주소로 고정 알림 메일을 보내는 용도로만 <code>gmail.send</code> 권한을 사용합니다.</p>`,
        ),
      )
    })
    app.get('/privacy', (_req, res) => {
      res.set('X-Content-Type-Options', 'nosniff').type('html').send(
        page(
          'Privacy Policy',
          `<h1>Privacy Policy</h1>
<p><strong>Data Accessed:</strong> This application requests only the <code>https://www.googleapis.com/auth/gmail.send</code> OAuth scope. It does not read, list, search, or modify existing emails.</p>
<p><strong>Data Usage:</strong> The Gmail API is used strictly to send a fixed plain-text notification email ("SCV Gemini wake") to the recipient address configured by the user. No task contents, source code, or file paths are included in the email.</p>
<p><strong>Storage &amp; Sharing:</strong> OAuth credentials and refresh tokens are stored exclusively on the user's own local machine (<code>~/.scv-withgemini/gmail.json</code>, mode 0600). No Google user data is collected by, transmitted to, or shared with any third party.</p>
<p><strong>Limited Use:</strong> This application's use of information received from Google APIs adheres to the <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including the Limited Use requirements.</p>
<p><strong>Data Deletion:</strong> Delete <code>~/.scv-withgemini/gmail.json</code> on your machine and revoke access anytime at <a href="https://myaccount.google.com/permissions">Google Account Permissions</a>.</p>
<hr>
<h2>개인정보처리방침</h2>
<p>본 애플리케이션은 <code>gmail.send</code> 권한만 요청하며 기존 이메일을 열람하거나 수정하지 않습니다. 사용자가 지정한 수신 주소로 고정된 알림 메일을 발송하는 용도로만 사용하며, OAuth 토큰은 사용자의 로컬 기기(<code>~/.scv-withgemini/gmail.json</code>)에만 저장되고 제3자에게 공유되지 않습니다. 로컬 파일 삭제 및 Google 계정 권한 해제로 언제든 연결을 종료할 수 있습니다.</p>`,
        ),
      )
    })
    app.get('/terms', (_req, res) => {
      res.set('X-Content-Type-Options', 'nosniff').type('html').send(
        page(
          'Terms of Service',
          `<h1>Terms of Service</h1>
<p>scv-withgemini is an open-source, self-hosted software tool intended for personal developer workflows. It is provided "as is", without warranty of any kind.</p>
<p>Users are responsible for securing their own local machine, Google Cloud OAuth credentials, and tunnel endpoints. By authorizing Gmail access, you instruct your local instance to send wake notification emails to your configured address.</p>
<hr>
<h2>서비스 약관</h2>
<p>scv-withgemini는 개인 개발 워크플로를 위한 오픈소스 셀프호스팅 도구이며, 어떠한 보증 없이 있는 그대로("as is") 제공됩니다. 로컬 환경, Google OAuth 인증 정보 및 터널 엔드포인트의 보안 관리는 사용자 본인의 책임입니다.</p>`,
        ),
      )
    })
  }
  return app
}
