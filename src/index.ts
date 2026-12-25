#!/usr/bin/env node
import { started, useUpdate } from './update.js'
import { attach, serve } from './service.js'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { mkdirSync, lstatSync } from 'node:fs'
import { gmail, login, setup } from './gmail.js'
import { setupTunnel } from './tunnel.js'
import { runCli, usage, setupGuide } from './cli.js'
import { runInteractiveSetup } from './setup.js'
import { projectRoot } from './workspace.js'
import { retryBusy, Tasks } from './tasks.js'

process.umask(0o077)
const dir = join(homedir(), '.scv-withgemini')
const args = process.argv.slice(2)
if (args.length === 1 && ['setup', 'help', '--help', '-h'].includes(args[0])) {
  if (args[0] === 'setup' && process.stdin.isTTY && process.stdout.isTTY) {
    await runInteractiveSetup()
  } else {
    console.log(args[0] === 'setup' ? setupGuide : usage)
  }
} else {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = lstatSync(dir)
  if (!info.isDirectory() || info.mode & 0o077)
    throw Error('Expected private ~/.scv-withgemini directory')
  const [command, path, to] = args
  if (!command) {
    if (!(await useUpdate(dir))) await start()
  } else if (command === '--http-service' && args.length === 1) await serve(dir)
  else {
    try {
      if (command === 'gmail-setup' && args.length <= 2) console.log(setup(path))
      else if (command === 'tunnel-setup' && args.length >= 2) {
        const rest = args.slice(1)
        const branding = rest.includes('--branding')
          ? true
          : rest.includes('--no-branding')
            ? false
            : undefined
        const positional = rest.filter(
          (a) => a !== '--branding' && a !== '--no-branding',
        )
        if (positional.length < 1 || positional.length > 2)
          throw Error(
            'Usage: scv-withgemini tunnel-setup HOSTNAME [TUNNEL_NAME] [--branding|--no-branding]',
          )
        console.log(
          await setupTunnel(dir, positional[0], positional[1], { branding }),
        )
      } else if (command === 'gmail-login' && path && to && args.length === 3) {
        await login(dir, path, to)
        console.error('Gmail configured. Restart the agy MCP process. No email sent.')
      } else if (command === 'gmail-status') {
        console.log(gmail(dir) ? 'Gmail configured' : 'Gmail not configured')
      } else {
        const code = await runCli(dir, args)
        if (code === -1) console.error(usage)
        process.exitCode = code === -1 ? 1 : code
      }
    } catch (e) {
      console.error(command === 'gmail-login' && e instanceof SyntaxError
        ? 'Invalid client JSON' : (e as Error).message)
      process.exitCode = 1
    }
  }
}

async function start() {
  ;(globalThis as Record<symbol, unknown>)[started] = true
  const [{ developer }, { InMemoryTaskStore }, { StdioServerTransport }] = await Promise.all([
    import('./mcp.js'),
    import('@modelcontextprotocol/sdk/experimental/tasks/stores/in-memory.js'),
    import('@modelcontextprotocol/sdk/server/stdio.js'),
  ])
  const notify = gmail(dir)
  const tasks = await Tasks.open(join(dir, 'tasks.sqlite'), await projectRoot(), notify)
  const store = new InMemoryTaskStore()
  const local = developer(tasks, store)
  const controller = new AbortController()
  let lease: Awaited<ReturnType<typeof attach>> | undefined
  async function stop(error?: Error) {
    if (controller.signal.aborted) return
    controller.abort()
    if (error) {
      console.error(error.message)
      process.exitCode = 1
    }
    process.stdin.pause()
    setTimeout(() => process.exit(process.exitCode ?? 0), 3000).unref()
    store.cleanup()
    await local.close().catch((e) => console.error(e.message))
    await tasks.drain()
    if (lease && !lease.destroyed) lease.end()
  }
  process.once('SIGINT', () => void stop())
  process.once('SIGTERM', () => void stop())
  process.stdin.once('end', () => void stop())
  process.stdin.once('close', () => void stop())
  process.stdin.once('error', (error: NodeJS.ErrnoException) =>
    void stop(error.code === 'ECONNRESET' ? undefined : error),
  )
  process.stdout.once('error', stop)
  process.stdout.once('close', () => void stop())
  try {
    lease = await attach(dir, controller.signal, stop, notify?.target)
    if (controller.signal.aborted) {
      lease.end()
      return
    }
    await local.connect(new StdioServerTransport())
    if (await retryBusy(() => tasks.toolsChanged(), controller.signal))
      console.error('Gemini MCP tools changed. Reconnect the Gemini connector and start a new session.')
  } catch (e) {
    await stop(e as Error)
  }
}
