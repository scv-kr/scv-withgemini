import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstatSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import {
  connect,
  createServer as createSocketServer,
  type Socket,
} from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { gmail } from './gmail.js'
import { Tasks, toolRevision } from './tasks.js'
import { brandingEnabled, quickTunnel } from './tunnel.js'

const { version }: { version: string } = createRequire(import.meta.url)('../package.json')
const enabled = (name: string) =>
  ['1', 'true'].includes(process.env[name] ?? '')
const fixed = process.env.GEMINI_PUBLIC_ORIGIN?.trim() || ''
const rawPort = process.env.GEMINI_LOCAL_PORT?.trim()
const port = !rawPort ? 18787 : Number(rawPort)
if (!Number.isInteger(port) || port < 0 || port > 65535)
  throw Error('Invalid GEMINI_LOCAL_PORT: ' + rawPort)
const permissions = {
  allowShell: enabled('GEMINI_ALLOW_SHELL'),
  allowChecks: enabled('GEMINI_ALLOW_CHECKS'),
  lockRegistration: enabled('GEMINI_LOCK_REGISTRATION'),
}
const settingsFor = (dir: string, wake?: string) => JSON.stringify({
  wake,
  version,
  toolRevision,
  port,
  fixed,
  branding: brandingEnabled(dir),
  ...permissions,
})

function socketPath(dir: string) {
  const path = join(dir, 'service.sock')
  if (Buffer.byteLength(path) > 107) throw Error('Service socket path too long')
  return path
}

export function tryLock(path: string) {
  const lock = new DatabaseSync(path)
  try {
    lock.exec('BEGIN EXCLUSIVE')
    return lock
  } catch (e) {
    lock.close()
    if ((e as { errcode?: number }).errcode !== 5) throw e
  }
}

export async function attach(
  dir: string,
  signal: AbortSignal,
  lost: (e: Error) => void,
  target?: string,
) {
  const settings = settingsFor(dir, target)
  const path = socketPath(dir)
  let startup: DatabaseSync | undefined
  let child: ReturnType<typeof spawn> | undefined
  let failure: Error | undefined
  try {
    for (let i = 0; i < 200; i++) {
      signal.throwIfAborted()
      if (failure) throw failure
      const socket = connect(path)
      try {
        await once(socket, 'connect')
      } catch (e) {
        if (
          !['ENOENT', 'ECONNREFUSED'].includes(
            (e as NodeJS.ErrnoException).code ?? '',
          )
        )
          throw e
        if (!startup) {
          startup = tryLock(join(dir, 'startup.sqlite'))
          if (!startup) await delay(25, undefined, { signal })
          continue
        }
        if (!child) {
          child = spawn(process.execPath, [process.argv[1], '--http-service'], {
            detached: true,
            stdio: ['ignore', 'ignore', 'pipe'],
          })
          child.unref()
          if ('unref' in child.stderr!) (child.stderr as Socket).unref()
          child.stderr!.on('data', (chunk) => process.stderr.write(chunk))
          child.once('error', (err) => {
            failure = err
          })
          child.once('exit', (code) => {
            if (code === 75 || code === 0) child = undefined
            else failure = Error('Gemini HTTP service failed to start')
          })
        }
        await delay(25, undefined, { signal })
        continue
      }
      socket.on('error', lost)
      const lines = createInterface({ input: socket })
      lines.on('error', lost)
      const closed = new Error('Gemini HTTP service disconnected')
      const hello = await new Promise<string>((resolve, reject) => {
        lines.once('line', (hello) => {
          if (hello === settings)
            lines.on('line', (line) => console.error(line))
          resolve(hello)
        })
        socket.once('close', () => reject(closed))
        socket.setTimeout(5000, () => socket.destroy())
      })
      socket.setTimeout(0)
      if (hello !== settings) {
        socket.destroy()
        throw Error(
          'Gemini service settings differ. Close all clients before changing settings.',
        )
      }
      socket.once('close', () => lost(closed))
      return socket
    }
    throw Error('Timed out starting Gemini HTTP service')
  } finally {
    startup?.close()
  }
}

export async function serve(dir: string) {
  const { application, nonce, publicOrigin } = await import('./http.js')
  const settings = settingsFor(dir, gmail(dir)?.target)
  const path = socketPath(dir)
  const lock = tryLock(join(dir, 'service.sqlite'))
  if (!lock) {
    process.exitCode = 75
    return
  }
  const stale = lstatSync(path, { throwIfNoEntry: false })
  if (stale?.isSocket()) rmSync(path)
  else if (stale) throw Error('Unexpected file at service socket path')
  const tasks = await Tasks.open(join(dir, 'tasks.sqlite'))
  const controller = new AbortController()
  const listener = createServer()
  const config = join(dir, 'connection.json')
  const clients = new Set<Socket>()
  let ready = false
  const announce = (line: string) => {
    for (const socket of clients)
      if (!socket.destroyed && socket.writable) socket.write(line + '\n')
  }
  const startup = setTimeout(() => stop(), 5000)
  const leases = createSocketServer({ allowHalfOpen: true }, (socket) => {
    clearTimeout(startup)
    clients.add(socket)
    socket.on('error', () => socket.destroy())
    const release = () => {
      if (!clients.delete(socket)) return
      if (!clients.size) stop()
      socket.end()
    }
    socket.once('end', release)
    socket.once('close', release)
    socket.write(settings + '\n')
    if (ready) socket.write('Gemini MCP connection details in ' + config + '\n')
    socket.resume()
  })
  function stop(error?: Error) {
    if (controller.signal.aborted) return
    clearTimeout(startup)
    if (error) {
      if (clients.size) announce(error.message)
      else console.error(error.message)
      process.exitCode = 1
    }
    controller.abort()
    const hadSocket = leases.listening
    leases.close()
    listener.close()
    listener.closeAllConnections()
    if (hadSocket) rmSync(path, { force: true })
    if (ready) rmSync(config, { force: true })
    for (const socket of clients) socket.end()
    lock?.close()
    setTimeout(() => process.exit(process.exitCode ?? 0), 1000).unref()
  }
  process.once('SIGINT', () => stop())
  process.once('SIGTERM', () => stop())
  try {
    listener.listen(port, '127.0.0.1')
    await once(listener, 'listening')
    const address = listener.address()
    if (!address || typeof address === 'string')
      throw Error('No local listener')
    let app: ReturnType<typeof application> | undefined
    listener.on('request', (req, res) => {
      if (app) app(req, res)
      else res.writeHead(503).end()
    })
    leases.listen(path)
    await once(leases, 'listening')
    const origin = fixed
      ? publicOrigin(fixed)
      : await quickTunnel(address.port, controller.signal, stop)
    if (controller.signal.aborted) return
    const key = nonce()
    app = application(
      origin,
      key,
      tasks,
      fixed ? join(dir, 'oauth.json') : undefined,
      {
        ...permissions,
        branding: brandingEnabled(dir),
        signal: controller.signal,
        onAudit: announce,
      },
    )
    const tmp = config + '.' + nonce()
    try {
      writeFileSync(
        tmp,
        JSON.stringify({ url: origin + '/mcp', approvalKey: key }, null, 2) +
          '\n',
        { flag: 'wx', mode: 0o600 },
      )
      renameSync(tmp, config)
    } catch (error) {
      rmSync(tmp, { force: true })
      throw error
    }
    ready = true
    announce('Gemini MCP connection details in ' + config)
  } catch (e) {
    stop(e as Error)
  }
}
