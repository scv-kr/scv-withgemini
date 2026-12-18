import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { gmail } from './gmail.js'
import { Tasks, terminal } from './tasks.js'

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  if (i === -1) return undefined
  if (i + 1 >= args.length) throw Error(`Missing value for ${name}`)
  return args[i + 1]
}

export async function runCli(dir: string, argv: string[]): Promise<number> {
  const [group, sub, ...rest] = argv
  const tasks = new Tasks(join(dir, 'tasks.sqlite'), gmail(dir))
  if (group === 'task') {
    if (sub === 'list') {
      const state = flag(rest, '--state')
      const limitRaw = flag(rest, '--limit')
      const limit = limitRaw ? Number(limitRaw) : 0
      const jobs = tasks
        .all()
        .filter(
          (t) =>
            !state ||
            (state === 'active'
              ? !terminal(t.state)
              : state === 'terminal'
                ? terminal(t.state)
                : t.state === state),
        )
        .slice(limit > 0 ? -limit : 0)
      if (!jobs.length) {
        console.log('No tasks.')
        return 0
      }
      for (const t of jobs) {
        console.log(
          `${t.id}  ${t.state.padEnd(14)}  ${t.kind.padEnd(6)}  ${t.updated_at}  ${t.workspace}`,
        )
      }
      return 0
    }
    if (sub === 'status' && rest[0]) {
      const t = tasks.get(rest[0])
      console.log(JSON.stringify(t, null, 2))
      return 0
    }
    if (sub === 'result' && rest[0]) {
      const t = tasks.get(rest[0])
      if (!terminal(t.state)) {
        console.error(`Task ${t.id} is not finished (state: ${t.state})`)
        return 3
      }
      console.log(JSON.stringify(t.result, null, 2))
      return t.state === 'completed' ? 0 : 3
    }
    if (sub === 'send' && rest[0] && rest.length >= 2) {
      const t = tasks.get(rest[0])
      const text = rest.slice(1).join(' ').trim()
      if (!text) throw Error('Empty message')
      const seq = tasks.message(t, 'owner', text)
      const wake = tasks.wake(t)
      console.log(JSON.stringify({ id: t.id, seq, state: t.state, wake: wake.wake }))
      return 0
    }
    if (sub === 'wake' && rest[0]) {
      const out = tasks.wake(tasks.get(rest[0]))
      console.log(JSON.stringify({ task_id: out.task_id, state: out.state, wake_message: out.wake_message }))
      return 0
    }
    if (sub === 'cancel' && rest[0]) {
      const t = tasks.cancel(rest[0])
      console.log(JSON.stringify({ id: t.id, state: t.state }))
      return 0
    }
    if (sub === 'watch' && rest[0]) {
      const id = rest[0]
      const timeoutSecs = Number(flag(rest.slice(1), '--timeout-secs') ?? 300)
      const deadline = Date.now() + Math.max(timeoutSecs, 1) * 1000
      let actIdx = 0
      let msgIdx = 0
      for (;;) {
        const t = tasks.get(id)
        while (actIdx < t.activity.length) {
          console.log(`[activity] ${t.activity[actIdx++]}`)
        }
        while (msgIdx < t.messages.length) {
          const m = t.messages[msgIdx++]
          console.log(`[${m.actor} #${m.seq}] ${m.text}`)
        }
        if (terminal(t.state)) {
          if (t.result) console.log(JSON.stringify(t.result, null, 2))
          return t.state === 'completed' ? 0 : 3
        }
        if (Date.now() >= deadline) {
          console.error(`Watch timed out (state: ${t.state})`)
          return 4
        }
        await delay(500)
      }
    }
    throw Error(
      'Usage: scv-withgemini task <list|status <id>|result <id>|send <id> <text>|wake <id>|cancel <id>|watch <id>>',
    )
  }
  if (group === 'check') {
    const ws = flag(rest, '--workspace')
    if (!ws) throw Error('Missing --workspace <path>')
    if (sub === 'set') {
      const name = flag(rest, '--name')
      if (!name) throw Error('Missing --name <name>')
      const sep = rest.indexOf('--')
      if (sep === -1 || sep + 1 >= rest.length)
        throw Error('Missing command after --')
      const timeoutRaw = flag(rest.slice(0, sep), '--timeout-secs')
      const saved = tasks.setCheck(
        ws,
        name,
        rest.slice(sep + 1),
        timeoutRaw ? Number(timeoutRaw) : 120,
      )
      console.log(JSON.stringify(saved, null, 2))
      return 0
    }
    if (sub === 'list') {
      console.log(JSON.stringify(tasks.listChecks(ws), null, 2))
      return 0
    }
    if (sub === 'remove') {
      const name = flag(rest, '--name')
      if (!name) throw Error('Missing --name <name>')
      const removed = tasks.removeCheck(ws, name)
      console.log(JSON.stringify({ removed }))
      return removed ? 0 : 1
    }
    throw Error(
      'Usage: scv-withgemini check <set --workspace <path> --name <name> [--timeout-secs <N>] -- <cmd...>|list --workspace <path>|remove --workspace <path> --name <name>>',
    )
  }
  if (group === 'rules') {
    if (sub === 'show') {
      console.log(JSON.stringify(tasks.getRules(), null, 2))
      return 0
    }
    if (sub === 'set') {
      const clearText = rest.includes('--clear-text')
      const clearBranch = rest.includes('--clear-branch')
      const text = clearText ? null : flag(rest, '--text')
      const branch = clearBranch ? null : flag(rest, '--branch')
      if (text === undefined && branch === undefined)
        throw Error(
          'Specify --text <text>, --clear-text, --branch <name>, or --clear-branch',
        )
      console.log(JSON.stringify(tasks.setRules({ text, branch }), null, 2))
      return 0
    }
    throw Error(
      'Usage: scv-withgemini rules <show|set [--text <text>|--clear-text] [--branch <name>|--clear-branch]>',
    )
  }
  return -1
}
