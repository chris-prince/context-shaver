// The messages a request is logged as received, end to end: the real proxy,
// started as its own process with --log-step-events, in front of a stand-in
// upstream, sent Claude Code's request with a deferred-tools list and a skill
// list. The proxy defers a tool (forceDefer adds it to the list) and drops a
// skill (shaveSkills takes it off), so what went up differs from what came in:
// the request line's `received` is the messages as the client sent them, and
// `messages` is what went up.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { messagesOf, receivedOf } from '../src/log.ts'

const ROOT = path.resolve(import.meta.dirname, '..')
const DEFERRED = 'Use ToolSearch with query "select:<name>[,<name>...]" to load tool schemas before calling them:\nMcp\n'
const SKILLS = 'The following skills are available for use with the Skill tool:\n\n- keep: A skill it keeps.\n- gone: A skill it drops.\n\nMore text.'

test('a request the proxy changed only in its base logs the messages the client sent as received', async () => {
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
  const dir = mkdtempSync(path.join(tmpdir(), 'received-base-e2e-'))
  const policy = path.join(dir, 'policy.json')
  writeFileSync(policy, JSON.stringify({ tool_shaver_rules: { claude: [{ name: 'Agent', action: 'defer' }] }, skill_shaver_rules: [{ name: 'gone', action: 'drop' }] }) + '\n')
  const child = spawn(process.execPath, [path.join(ROOT, 'src/server.ts'), '--port', '0', '--upstream', up, '--dir', dir, '--policy', policy, '--log-step-events'], { stdio: ['ignore', 'ignore', 'pipe'] })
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
    const tool = (name: string, more = {}) => ({ name, description: `The ${name} tool.`, input_schema: { type: 'object', properties: {} }, ...more })
    const messages = [
      { role: 'system', content: SKILLS },
      { role: 'system', content: [{ type: 'text', text: DEFERRED }] },
      { role: 'user', content: [{ type: 'text', text: 'Start an agent.' }] },
    ]
    const body = {
      model: 'claude-opus-5-5',
      max_tokens: 1000,
      metadata: { user_id: JSON.stringify({ session_id: 's1' }) },
      system: [{ type: 'text', text: 'You are Claude Code.' }],
      tools: [tool('Bash'), tool('Agent'), tool('ToolSearch'), tool('Mcp', { defer_loading: true })],
      messages,
    }
    const r = await fetch(`${url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-claude-code-session-id': 's1' }, body: JSON.stringify(body) })
    assert.equal(r.status, 200)
    await r.text()
    const logs = path.join(dir, 'logs')
    const key = readdirSync(logs).find((f) => f.startsWith('claude-'))
    assert.ok(key, `no log in ${logs}`)
    const lines = readFileSync(path.join(logs, key, 'step_events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const object = (hash: string) => JSON.parse(readFileSync(path.join(logs, key, 'objects', `${hash}.json`), 'utf8'))
    const text = (m: { content: unknown }) => (typeof m.content === 'string' ? m.content : (m.content as { text: string }[]).map((b) => b.text).join(''))
    const request = lines.find((e) => e.event === 'request')!
    const sent = messagesOf(request).map((q) => text(object(q.hash)))
    // The proxy did change the base: Agent is on the list, gone is off it.
    assert.match(sent[1], /\nAgent\n/)
    assert.doesNotMatch(sent[0], /gone/)
    // What it logs as received is what the client sent, logged since it differs.
    assert.ok(request.received, 'no received on the request line')
    const received = receivedOf(lines)[0].map((h) => object(h))
    assert.deepEqual(received, messages)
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
