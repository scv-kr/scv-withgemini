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
    while (tokens.size >= 1000) {
      const oldest = tokens.keys().next().value
      if (oldest === undefined) break
      tokens.delete(oldest)
    }
    tokens.set(access_token, { ...g, until: Date.now() + 3600000 })
    refresh.set(refresh_token, { ...g, until: Date.now() + 30 * 86400000 })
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
      if (pending.size >= 500) {
        audit('authorize.rate_limited', 'pending')
        res.set('Cache-Control', 'no-store').status(429).send('Too many pending authorizations')
        return
      }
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
      const g = grant(refresh, token, client.client_id)
      if (
        (audience && audience.href !== resource.href) ||
        scopes?.some((s) => !g.params.scopes?.includes(s))
      )
        throw new InvalidGrantError('Invalid grant')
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
  return app
}
