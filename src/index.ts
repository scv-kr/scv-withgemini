#!/usr/bin/env node
import { createServer } from 'node:http'
import { once } from 'node:events'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  mkdirSync,
  writeFileSync,
  renameSync,
  rmSync,
  lstatSync,
} from 'node:fs'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { developer } from './mcp.js'
import { gmail, login, setup } from './gmail.js'
import { runCli } from './cli.js'
import { Tasks } from './tasks.js'
import { quickTunnel } from './tunnel.js'
import { application, nonce, publicOrigin } from './http.js'

process.umask(0o077)
const dir = join(homedir(), '.scv-withgemini')
mkdirSync(dir, { recursive: true, mode: 0o700 })
const info = lstatSync(dir)
if (!info.isDirectory() || info.mode & 0o077)
  throw Error('Expected private ~/.scv-withgemini directory')
const [command, path, to] = process.argv.slice(2)
if (command) {
  if (command === 'gmail-setup' && process.argv.length <= 4) {
    try {
      console.log(setup(path))
    } catch (e) {
      console.error((e as Error).message)
      process.exitCode = 1
    }
  } else if (
    command === 'gmail-login' &&
    path &&
    to &&
    process.argv.length === 5
  ) {
    try {
      await login(dir, path, to)
      console.error(
        'Gmail configured. Restart the agy MCP process. No email sent.',
      )
    } catch (e) {
      console.error(
        e instanceof SyntaxError ? 'Invalid client JSON' : (e as Error).message,
      )
      process.exitCode = 1
    }
  } else if (command === 'gmail-status') {
    console.log(gmail(dir) ? 'Gmail configured' : 'Gmail not configured')
  } else {
    try {
      const code = await runCli(dir, process.argv.slice(2))
      if (code === -1) {
        console.error(
          'Usage: scv-withgemini [gmail-setup [PROJECT_ID] | gmail-login CLIENT_JSON RECIPIENT | gmail-status | task ... | check ... | rules ...]',
        )
        process.exitCode = 1
      } else {
        process.exitCode = code
      }
    } catch (e) {
      console.error((e as Error).message)
      process.exitCode = 1
    }
  }
  process.exit(process.exitCode ?? 0)
}
const tasks = new Tasks(join(dir, 'tasks.sqlite'), gmail(dir))
const local = developer(tasks)
const controller = new AbortController()
const listener = createServer()
const config = join(dir, 'connection.json')
let ready = false
function stop(error?: Error) {
  if (controller.signal.aborted) return
  if (error) {
    console.error(error.message)
    process.exitCode = 1
  }
  controller.abort()
  listener.close()
  listener.closeAllConnections()
  if (ready) rmSync(config, { force: true })
  process.stdin.pause()
  setTimeout(() => process.exit(process.exitCode ?? 0), 500).unref()
}
process.once('SIGINT', () => stop())
process.once('SIGTERM', () => stop())
process.stdin.once('end', () => stop())
try {
  listener.listen(Number(process.env.GEMINI_LOCAL_PORT ?? 18787), '127.0.0.1')
  await once(listener, 'listening')
  const address = listener.address()
  if (!address || typeof address === 'string') throw Error('No local listener')
  let app: ReturnType<typeof application> | undefined
  listener.on('request', (req, res) => {
    if (app) app(req, res)
    else res.writeHead(503).end()
  })
  await local.connect(new StdioServerTransport())
  const fixed = process.env.GEMINI_PUBLIC_ORIGIN?.trim()
  const origin = fixed
    ? publicOrigin(fixed)
    : await quickTunnel(address.port, controller.signal, stop)
  const key = nonce()
  const envOn = (name: string) =>
    process.env[name] === '1' || process.env[name] === 'true'
  app = application(
    origin,
    key,
    tasks,
    fixed ? join(dir, 'oauth.json') : undefined,
    {
      allowShell: envOn('GEMINI_ALLOW_SHELL'),
      allowChecks: envOn('GEMINI_ALLOW_CHECKS'),
      lockRegistration: envOn('GEMINI_LOCK_REGISTRATION'),
    },
  )
  const tmp = config + '.' + process.pid
  writeFileSync(
    tmp,
    JSON.stringify({ url: origin + '/mcp', approvalKey: key }, null, 2) + '\n',
    { flag: 'wx', mode: 0o600 },
  )
  renameSync(tmp, config)
  ready = true
  console.error('Gemini MCP connection details in ' + config)
} catch (e) {
  stop(e as Error)
}
