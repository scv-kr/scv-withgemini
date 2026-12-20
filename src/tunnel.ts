import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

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
