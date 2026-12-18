import express from 'express'
import { randomBytes } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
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
  allowShell = false,
) {
  const app = express()
  app.disable('x-powered-by')
  const resource = new URL('/mcp', origin)
  const clients = new Map<string, OAuthClientInformationFull>()
  type Grant = { client: string; params: AuthorizationParams; until: number }
  const pending = new Map<string, Grant>()
  const codes = new Map<string, Grant>()
  const tokens = new Map<string, Grant>()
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
  }
  function issue(g: Grant) {
    const access_token = nonce()
    const refresh_token = nonce()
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
        if (clients.size >= 500) throw new InvalidGrantError('Invalid grant')
        const client = { ...data, client_id: nonce() }
        clients.set(client.client_id, client)
        persist()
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
      for (const [k, v] of pending) if (v.until < Date.now()) pending.delete(k)
      pending.set(id, {
        client: client.client_id,
        params,
        until: Date.now() + 300000,
      })
      res.set({
        'Content-Security-Policy':
          "default-src 'none'; form-action 'self' https:; frame-ancestors 'none'",
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      })
      res.send(
        `<h1>Approve Gemini workspace access</h1><p>Only approve a Gemini connection you started. Verify this callback host: <strong>${redirect.hostname}</strong></p><form method="post" action="/approve"><input type="hidden" name="id" value="${id}"><input type="password" name="key" required autocomplete="off"><button>Approve</button></form>`,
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
      if (
        redirect !== g.params.redirectUri ||
        (audience && audience.href !== resource.href)
      )
        throw new InvalidGrantError('Invalid grant')
      codes.delete(code)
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
      const g = pending.get(req.body?.id)
      if (!g || g.until < Date.now() || req.body.key !== key) {
        res.sendStatus(403)
        return
      }
      pending.delete(req.body.id)
      const code = nonce()
      codes.set(code, { ...g, until: Date.now() + 60000 })
      const url = new URL(g.params.redirectUri)
      url.searchParams.set('code', code)
      if (g.params.state) url.searchParams.set('state', g.params.state)
      res.redirect(303, url.href)
    },
  )
  app.post(
    '/mcp',
    requireBearerAuth({
      verifier: provider,
      expectedResource: resource,
      resourceMetadataUrl: origin + '/.well-known/oauth-protected-resource/mcp',
    }),
    express.json({ limit: '1mb' }),
    async (req, res) => {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      })
      const server = remote(tasks, { allowShell })
      res.on('close', () => void server.close())
      await server.connect(transport)
      await transport.handleRequest(req, res, req.body)
    },
  )
  app.all('/mcp', (_req, res) => res.set('Allow', 'POST').sendStatus(405))
  return app
}
