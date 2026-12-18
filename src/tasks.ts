import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { workspace } from './workspace.js'

const now = () => new Date().toISOString()
export const terminal = (state: string) =>
  ['completed', 'failed', 'cancelled'].includes(state)
export const assistant = 'gemini-agent'
type Message = { seq: number; actor: string; text: string; at: string }
export type Job = {
  id: string
  assistant: string
  kind: string
  workspace: string
  instructions: string
  session: boolean
  state: string
  created_at: string
  updated_at: string
  epoch: number
  result: Record<string, unknown> | null
  messages: Message[]
  activity: string[]
  seen: number
  wakeId?: string
}
export type Notify = () => Promise<void>
export class Tasks {
  private db: DatabaseSync
  constructor(
    file: string,
    private notify?: Notify,
  ) {
    this.db = new DatabaseSync(file)
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, data TEXT NOT NULL)',
    )
  }
  all() {
    return this.db
      .prepare('SELECT data FROM tasks ORDER BY rowid')
      .all()
      .map((r) => JSON.parse(String(r.data)) as Job)
  }
  get(id: string): Job {
    const r = this.db.prepare('SELECT data FROM tasks WHERE id=?').get(id)
    if (!r) throw Error('Unknown task')
    return JSON.parse(String(r.data))
  }
  save(t: Job, event: string) {
    t.updated_at = now()
    t.activity.push(t.updated_at + ' ' + event)
    this.db
      .prepare(
        'INSERT INTO tasks VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
      )
      .run(t.id, JSON.stringify(t))
    return t
  }
  create(
    path: string,
    exact: boolean,
    kind: string,
    instructions: string,
    session = false,
  ) {
    const t: Job = {
      id: randomUUID(),
      assistant,
      workspace: workspace(path, exact),
      kind,
      instructions,
      session,
      created_at: now(),
      updated_at: now(),
      epoch: 1,
      state: 'created',
      result: null,
      messages: [],
      activity: [],
      seen: 0,
    }
    return this.wake(t)
  }
  wake(t: Job) {
    if (terminal(t.state)) throw Error('Task closed')
    const key = (t.wakeId = randomUUID())
    if (t.state !== 'accepted')
      t.state = this.notify ? 'wake_requested' : 'created'
    this.save(t, this.notify ? 'wake_requested' : 'manual wake required')
    const finish = (event: string) => {
      const current = this.get(t.id)
      if (current.wakeId !== key || terminal(current.state)) return
      if (current.state === 'wake_requested') current.state = event
      this.save(current, event)
    }
    if (this.notify)
      this.notify().then(
        () => finish('wake_delivered'),
        () => finish('wake_failed'),
      )
    return {
      task_id: t.id,
      state: t.state,
      task: t,
      wake: {
        outcome: 'pending',
        reason: this.notify ? 'requested' : 'manual',
      },
      wake_message: this.notify
        ? 'Gmail wake queued'
        : 'Gmail is not configured. Run scv-withgemini gmail-login or ask Gemini to call get_assignment',
      next_step: 'task_get',
    }
  }
  message(t: Job, actor: string, text: string) {
    if (t.state !== 'accepted') throw Error('Task not accepted')
    const seq = t.messages.length + 1
    t.messages.push({ seq, actor, text, at: now() })
    this.save(t, actor + ' message')
    return seq
  }
  cancel(id: string, session = false) {
    const t = this.get(id)
    if (session && !t.session) throw Error('Not a session')
    if (terminal(t.state)) throw Error('Task closed')
    t.state = 'cancelled'
    return this.save(t, t.state)
  }
  claim() {
    const jobs = this.all()
    const t =
      jobs.find((j) => j.state === 'accepted') ??
      jobs.find((j) => !terminal(j.state))
    if (!t) return { task: null }
    const resumed = t.state === 'accepted'
    t.state = 'accepted'
    t.seen = t.messages.length
    this.save(t, resumed ? 'resumed' : 'accepted')
    return {
      task: t,
      resumed,
      access: t.kind === 'edit' ? 'read_write' : 'read_only',
    }
  }
}
