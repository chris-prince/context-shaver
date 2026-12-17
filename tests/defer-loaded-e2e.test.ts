// The deferred tools a conversation loads, end to end: the real proxy, started
// as its own process, in front of a stand-in upstream, sent Claude Code's
// request after a ToolSearch that loaded a tool the proxy defers and one
// Claude Code deferred itself. Only the first is journaled as loaded
// (Sent.defs.loaded): without the proxy it would be in the base, not loaded.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const DEFERRED = 'Use ToolSearch with query "select:<name>[,<name>...]" to load tool schemas before calling them:\nMcp\n'

test('a tool the proxy deferred that ToolSearch loads is journaled as loaded; one the client deferred is not', async () => {
  const server: Server = createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => (raw += d))
    req.on('end', () => {
      const body = JSON.parse(raw)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', usage: { input_tokens: Math.ceil(raw.length / 4), output_tokens: 1 } }))
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const up = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const dir = mkdtempSync(path.join(tmpdir(), 'defer-loaded-e2e-'))
  const policy = path.join(dir, 'policy.json')
  writeFileSync(policy, JSON.stringify({ tool_shaver_rules: { claude: [{ name: '*', action: 'defer' }] } }) + '\n')
  const child = spawn(process.execPath, [path.join(ROOT, 'src/server.ts'), '--port', '0', '--upstream', up, '--dir', dir, '--policy', policy], { stdio: ['ignore', 'ignore', 'pipe'] })
  try {
    let err = ''
    const url = await new Promise<string>((ok, fail) => {
      child.stderr!.on('data', (d) => {
        err += d
        const m = err.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)
        if (m) ok(m[1])
      })
      child.on('exit', (code) => fail(new Error(`the proxy exited (${code}): ${err}`)))
    })
    const tool = (name: string, more = {}) => ({ name, description: `The ${name} tool, described at some length.`, input_schema: { type: 'object', properties: {} }, ...more })
    const agent = tool('Agent')
    const body = {
      model: 'claude-opus-5-5',
      max_tokens: 1000,
      metadata: { user_id: JSON.stringify({ session_id: 's1' }) },
      system: [{ type: 'text', text: 'You are Claude Code.' }],
      // Bash, Read and ToolSearch are always loaded, Mcp is deferred by the
      // client: the proxy defers only Agent.
      tools: [tool('Bash'), tool('Read'), agent, tool('ToolSearch'), tool('Mcp', { defer_loading: true })],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Start an agent and call Mcp.' }] },
        { role: 'system', content: DEFERRED },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'ToolSearch', input: { query: 'select:Agent,Mcp' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'tool_reference', tool_name: 'Agent' }, { type: 'tool_reference', tool_name: 'Mcp' }] }] },
      ],
    }
    const r = await fetch(`${url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-claude-code-session-id': 's1' }, body: JSON.stringify(body) })
    assert.equal(r.status, 200)
    await r.text()
    const state = path.join(dir, 'state')
    const journal = readdirSync(state).find((f) => f.endsWith('.journal.jsonl'))
    assert.ok(journal, `no journal in ${state}`)
    const set = JSON.parse(readFileSync(path.join(state, journal), 'utf8').split('\n')[0]).set
    const bytes = JSON.stringify(agent).length
    assert.equal(set.defs.deferred, bytes)
    assert.equal(set.defs.loaded, bytes)
  } finally {
    // The proxy is stopped and has exited before its directory is removed,
    // so nothing writes to it meanwhile.
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill()
      await exited
    }
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
