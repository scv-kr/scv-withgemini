import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const hostnameRe =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i
const tunnelNameRe = /^[a-z0-9][a-z0-9_-]{0,62}$/i
const uuidRe =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

export function brandingEnabled(dir: string): boolean {
  const path = join(dir, 'branding.json')
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat || !stat.isFile() || stat.mode & 0o077) return false
  try {
    return JSON.parse(readFileSync(path, 'utf8'))?.enabled === true
  } catch {
    return false
  }
}

async function askBranding(): Promise<boolean> {
  if (!process.stdin.isTTY) return true
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    const answer = await new Promise<string>((resolve) =>
      rl.question(
        '테스트 모드 OAuth 토큰은 7일 후 만료됩니다. 장기 사용을 위해 이 도메인에 개인정보처리방침(/privacy) 및 서비스 약관(/terms) 페이지를 자동 생성할까요? (Y/n) ',
        resolve,
      ),
    )
    const normalized = answer.trim().toLowerCase()
    return normalized === '' || normalized === 'y' || normalized === 'yes'
  } finally {
    rl.close()
  }
}

export async function setupTunnel(
  dir: string,
  hostname: string,
  name = 'scv-withgemini',
  opts: { branding?: boolean; port?: number; home?: string } = {},
) {
  const port = opts.port ?? Number(process.env.GEMINI_LOCAL_PORT ?? 18787)
  const home = opts.home ?? homedir()
  if (!hostnameRe.test(hostname))
    throw Error('Invalid hostname: ' + hostname)
  if (!tunnelNameRe.test(name))
    throw Error('Invalid tunnel name: ' + name)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
    throw Error('Invalid local port: ' + port)
  const cfDir = join(home, '.cloudflared')
  if (!existsSync(join(cfDir, 'cert.pem')))
    throw Error(
      'Cloudflare origin certificate not found (~/.cloudflared/cert.pem). Run `cloudflared tunnel login` first.',
    )
  const branding = opts.branding ?? (await askBranding())
  const run = (args: string[]) => {
    try {
      return execFileSync('cloudflared', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60000,
      }).trim()
    } catch (error) {
      const err = error as NodeJS.ErrnoException & { stderr?: string }
      if (err.code === 'ENOENT')
        throw Error(
          'cloudflared CLI를 찾을 수 없습니다. https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/ 에서 설치하세요.',
        )
      const detail = err.stderr?.trim() || err.message
      throw Error('cloudflared command failed: ' + detail)
    }
  }
  let id: string | undefined
  const listRaw = run(['tunnel', 'list', '-o', 'json'])
  if (listRaw) {
    const existing = JSON.parse(listRaw) as Array<{ id?: string; name?: string }>
    id = existing.find((item) => item.name === name)?.id
  }
  if (!id) {
    const created = run(['tunnel', 'create', name])
    id = created.match(uuidRe)?.[0]
    if (!id) throw Error('Could not parse tunnel ID from cloudflared output')
  }
  run(['tunnel', 'route', 'dns', name, hostname])
  mkdirSync(cfDir, { recursive: true, mode: 0o700 })
  const configPath = join(cfDir, `${name}.yml`)
  const credentialsPath = join(cfDir, `${id}.json`)
  const yaml = [
    `tunnel: ${id}`,
    `credentials-file: ${credentialsPath}`,
    'ingress:',
    `  - hostname: ${hostname}`,
    `    service: http://127.0.0.1:${port}`,
    '  - service: http_status:404',
    '',
  ].join('\n')
  const tmpConfig = `${configPath}.${randomBytes(6).toString('hex')}.tmp`
  writeFileSync(tmpConfig, yaml, { mode: 0o600, flag: 'wx' })
  renameSync(tmpConfig, configPath)
  const brandingPath = join(dir, 'branding.json')
  const tmpBranding = `${brandingPath}.${randomBytes(6).toString('hex')}.tmp`
  writeFileSync(
    tmpBranding,
    JSON.stringify({ enabled: branding }, null, 2) + '\n',
    { mode: 0o600, flag: 'wx' },
  )
  renameSync(tmpBranding, brandingPath)
  const origin = `https://${hostname}`
  const brandingLines = branding
    ? `\n   Home:     ${origin}/\n   Privacy:  ${origin}/privacy\n   Terms:    ${origin}/terms`
    : ''
  return `Cloudflare named tunnel configured: ${name} (${id})
Config: ${configPath}

1. Start the tunnel:
   cloudflared tunnel --config ${configPath} --no-autoupdate run

2. Set MCP environment:
   GEMINI_PUBLIC_ORIGIN=${origin}

3. URLs (served while the MCP server is running):
   MCP:      ${origin}/mcp${brandingLines}`
}

export function quickTunnel(
  port: number,
  signal: AbortSignal,
  onExit: (error: Error) => void,
) {
  return new Promise<string>((resolve, reject) => {
    signal.throwIfAborted()
    const child = spawn(
      'cloudflared',
      ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:' + port],
      { stdio: ['ignore', 'pipe', 'pipe'], signal },
    )
    const onAbort = () => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null)
        return
      const force = setTimeout(() => child.kill('SIGKILL'), 500).unref()
      child.once('exit', () => clearTimeout(force))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const readers = [child.stderr, child.stdout].map((input) =>
      createInterface({ input }),
    )
    let failed = false
    let resolved = false
    const cleanup = () => {
      clearTimeout(timeout)
      if (!signal.aborted) signal.removeEventListener('abort', onAbort)
      for (const rl of readers) rl.close()
    }
    const timeout = setTimeout(() => {
      reject(
        new Error(
          'Cloudflare did not provide a Quick Tunnel URL within 45 seconds',
        ),
      )
      child.kill()
    }, 45000)
    const fail = (error: Error) => {
      if (failed) return
      failed = true
      cleanup()
      reject(error)
      if (!signal.aborted) onExit(error)
    }
    child.once('error', fail)
    child.once('exit', (code) => {
      signal.removeEventListener('abort', onAbort)
      fail(new Error('cloudflared exited with code ' + code))
    })
    for (const rl of readers) {
      rl.on('line', (line) => {
        if (resolved) return
        const match = line.match(
          /https:\/\/[a-z0-9-]+\.trycloudflare\.com(?=\s|$)/,
        )
        if (match) {
          resolved = true
          clearTimeout(timeout)
          resolve(match[0])
        }
      })
    }
  })
}
