import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'

export async function checkContract(child, workspace) {
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  async function request(method, params) {
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method, params, id: ++id }) + '\n',
    )
    for (;;) {
      const { done, value } = await lines.next()
      assert.ok(!done, 'MCP stopped before replying')
      const reply = JSON.parse(value)
      if (reply.id === id) return reply
    }
  }
  const init = await request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'contract', version: '1' },
  })
  assert.ok(init.result.capabilities.tools)
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
  const list = await request('tools/list', {})
  assert.deepEqual(list.result.tools.map((t) => t.name).sort(), [
    'session',
    'task_cancel',
    'task_create',
    'task_get',
    'task_list',
    'task_send',
    'task_wait',
    'task_wake',
  ])
  const tasks = await request('tools/call', {
    name: 'task_list',
    arguments: { assistant: 'gemini-agent' },
  })
  assert.ok(tasks.result && !tasks.result.isError)
  const denied = await request('tools/call', {
    name: 'session',
    arguments: { action: 'open', assistant: 'dot', workspace: process.cwd() },
  })
  assert.ok(denied.error || denied.result.isError)
  if (workspace) {
    const call = (name, args) =>
      request('tools/call', { name, arguments: args })
    const opened = await call('session', {
      action: 'open',
      assistant: 'gemini-agent',
      workspace,
    })
    const task_id = opened.result.structuredContent.task_id
    const direct = await call('task_wait', { task_id, timeout_secs: 0 })
    assert.equal(direct.result?.structuredContent?.timed_out, true, JSON.stringify(direct))
    const wait = await request('tools/call', {
      name: 'task_wait',
      arguments: { task_id, timeout_secs: 0 },
      task: { ttl: 10000 },
    })
    assert.ok(wait.result?.task, JSON.stringify(wait))
    const taskId = wait.result.task.taskId
    const status = await request('tasks/get', { taskId })
    assert.ok(status.result.status)
    const done = await request('tasks/result', { taskId })
    assert.equal(done.result.structuredContent.timed_out, true)
    await call('task_cancel', { id: task_id })
    const closed = await call('task_wait', { task_id, timeout_secs: 1 })
    assert.equal(closed.result.structuredContent.state, 'cancelled')
    assert.equal(closed.result.structuredContent.timed_out, false)
  }
}
