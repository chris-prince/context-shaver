// A streamed answer whose upstream ends cleanly before message_stop, as when
// a hop between the proxy and the API loses its own upstream mid-answer, is
// cut off, end to end: it's journaled bare as `cut off`, with the usage read by
// then, not as an answered request whose output is message_start's
// placeholder count. A whole answer is still journaled as answered, as is one
// whose stream ends with an error event, which says how it ended.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const ROOT = path.join(import.meta.dirname, '..')

// Each answer as `end.as` says: whole; short, ending after its first text,
// without message_delta or message_stop, the response itself ending cleanly;
// or failed, the same with an error event last.
async function upstream() {
  const end = { as: 'whole' as 'whole' | 'short' | 'failed' }
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      event('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'partial' } })
      if (end.as === 'failed') event('error', { error: { type: 'overloaded_error', message: 'Overloaded' } })
      if (end.as === 'whole') {
        event('content_block_stop', { index: 0 })
        event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 700, output_tokens_details: { thinking_tokens: 0 } } })
        event('message_stop', {})
      }
      res.end()
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const { port } = server.address() as { port: number }
  return { url: `http://127.0.0.1:${port}`, end, close: () => server.close() }
}

type Proxy = { url: string; dir: string; child: ChildProcess }
async function proxy(up: string): Promise<Proxy> {
  const dir = mkdtempSync(path.join(tmpdir(), 'truncated-e2e-'))
  const policy = path.join(dir, 'policy.json')
  writeFileSync(policy, JSON.stringify({ conversation_shaver_rules: { tool: [], user_and_assistant_text: [] }, tool_shaver_rules: { claude: [] }, skill_shaver_rules: [] }))
  const env: Record<string, string | undefined> = { ...process.env, HOME: dir }
  delete env.CLAUDE_CONFIG_DIR
  delete env.SHAVER_SEND_HTTP_HEADERS_WITH_PREFIX
  const child = spawn(process.execPath, [path.join(ROOT, 'src/server.ts'), '--port', '0', '--upstream', up, '--dir', dir, '--no-price-feed', '--policy', policy], { stdio: ['ignore', 'ignore', 'pipe'], env })
  let err = ''
  const url = await new Promise<string>((ok, fail) => {
    child.stderr!.on('data', (c) => {
      err += c
      const m = err.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)
      if (m) ok(m[1])
    })
    child.on('exit', () => fail(new Error(err)))
  })
  return { url, dir, child }
}

// The messages with a cache breakpoint on the last block, as Claude Code sends them.
const marked = (msgs: any[]) => [...msgs.slice(0, -1), { ...msgs.at(-1), content: msgs.at(-1).content.map((b: object, j: number, all: object[]) => (j === all.length - 1 ? { ...b, cache_control: { type: 'ephemeral' } } : b)) }]
const send = (p: Proxy, msgs: object[]) =>
  fetch(`${p.url}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-claude-code-session-id': 'truncated-test' },
    body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 1000, stream: true, system: 'sys', tools: [{ name: 'Read', description: 'reads', input_schema: { type: 'object' } }], messages: marked(msgs) }),
  }).then((r) => r.text())

// The journal's lines, once it has n of them (journaling can trail the reply).
async function journal(dir: string, n: number): Promise<any[]> {
  const state = path.join(dir, 'state')
  let lines: any[] = []
  for (let i = 0; i < 40; i++) {
    const f = existsSync(state) && readdirSync(state).find((x) => x.endsWith('.journal.jsonl'))
    lines = f ? readFileSync(path.join(state, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []
    if (lines.length >= n) break
    await new Promise((ok) => setTimeout(ok, 50))
  }
  return lines
}

test('a stream that ends before message_stop is journaled bare as cut off; a whole or failed one as answered', async () => {
  const up = await upstream()
  const p = await proxy(up.url)
  try {
    const user = (t: string) => ({ role: 'user', content: [{ type: 'text', text: t }] })
    await send(p, [user('first')])
    let lines = await journal(p.dir, 1)
    assert.equal(lines.length, 1)
    assert.equal(lines[0].usage?.output_tokens, 700, 'the whole answer is journaled with its final output count')
    up.end.as = 'short'
    const asked = [user('first'), { role: 'assistant', content: [{ type: 'text', text: 'partial' }] }, user('second')]
    await send(p, asked)
    lines = await journal(p.dir, 2)
    assert.equal(lines.length, 2)
    assert.equal(lines[1].usage, undefined, 'not journaled as an answered request')
    assert.equal(lines[1].bare?.why, 'cut off')
    assert.equal(lines[1].bare?.usage?.output_tokens, 1, "with the usage read by then: message_start's")
    up.end.as = 'failed'
    await send(p, asked)
    lines = await journal(p.dir, 3)
    assert.equal(lines.length, 3)
    assert.equal(lines[2].bare, undefined)
    assert.equal(lines[2].usage?.output_tokens, 1, 'a failed stream is journaled as answered, as before')
  } finally {
    p.child.kill()
    up.close()
  }
})
