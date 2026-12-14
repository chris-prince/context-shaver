// A conversation whose requests ask for an hour's cache is counted at what its
// upstream wrote, end to end: 5 minutes once a response's breakdown of writes
// by TTL shows only 5-minute entries (as a gateway that drops `ttl` would
// give), until one shows 1-hour entries again. Writes with no breakdown say
// nothing of it, and are logged under the TTL the request was counted at.
// scripts/stats-from-logs.ts replays the logs at the TTL counted.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { replay } from '../src/journal.ts'

const ROOT = path.join(import.meta.dirname, '..')

type Breakdown = Record<string, number> | undefined
type Proxy = {
  dir: string
  err: () => string
  // Sends the next prompt, its breakpoint marked `mark`, and returns its
  // request line once logged. The upstream reports writing `breakdown`.
  send: (mark: object, breakdown: Breakdown) => Promise<any>
}

// Runs `fn` against a proxy logging step events, in front of an upstream that
// answers every request with 1000 tokens written.
async function withProxy(fn: (p: Proxy) => Promise<void>) {
  const writes: Breakdown[] = []
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const breakdown = writes.shift()
      const usage = { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 1000, ...(breakdown && { cache_creation: breakdown }) }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
      event('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], usage } })
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } })
      event('content_block_stop', { index: 0 })
      event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } })
      event('message_stop', {})
      res.end()
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const up = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const dir = mkdtempSync(path.join(tmpdir(), 'ttl-e2e-'))
  const policy = path.join(dir, 'policy.json')
  writeFileSync(
    policy,
    JSON.stringify({
      before_autocompact_rules: [],
      conversation_shaver_rules: { tool: [], user_and_assistant_text: [{ action: 'summary', eligible_after: '10000000 tokens' }, { action: 'memoir', eligible_after: '10000000 tokens' }] },
      tool_shaver_rules: { claude: [] },
      skill_shaver_rules: [],
    }),
  )
  const env: Record<string, string | undefined> = { ...process.env, HOME: dir }
  delete env.CLAUDE_CONFIG_DIR
  const child = spawn(process.execPath, [path.join(ROOT, 'src/server.ts'), '--port', '0', '--upstream', up, '--dir', dir, '--no-price-feed', '--policy', policy, '--log-step-events'], { stdio: ['ignore', 'ignore', 'pipe'], env })
  let err = ''
  try {
    const url = await new Promise<string>((ok, fail) => {
      child.stderr!.on('data', (c) => {
        err += c
        const m = err.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)
        if (m) ok(m[1])
      })
      child.on('exit', () => fail(new Error(err)))
    })
    const msgs: object[] = []
    // The tool makes each request the conversation's, not a side request.
    const send = async (mark: object, breakdown: Breakdown) => {
      writes.push(breakdown)
      msgs.push({ role: 'user', content: [{ type: 'text', text: `prompt ${msgs.length}`, cache_control: mark }] })
      const r = await fetch(`${url}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-claude-code-session-id': 'ttl-test' },
        body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 10, stream: true, system: 'sys', tools: [{ name: 'Read', description: 'reads', input_schema: { type: 'object' } }], messages: msgs }),
      })
      await r.text()
      msgs[msgs.length - 1] = { role: 'user', content: [{ type: 'text', text: `prompt ${msgs.length - 1}` }] }
      msgs.push({ role: 'assistant', content: [{ type: 'text', text: 'ok' }] })
      const logs = path.join(dir, 'logs')
      for (let i = 0; i < 40; i++) {
        const lines = readdirSync(logs).flatMap((d) => readFileSync(path.join(logs, d, 'step_events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)))
        const reqs = lines.filter((x) => x.event === 'request' && x.inputTokens)
        if (reqs.length === msgs.length / 2) return reqs.at(-1)
        await new Promise((ok) => setTimeout(ok, 50))
      }
      assert.fail('no request line')
    }
    await fn({ dir, err: () => err, send })
  } finally {
    child.kill()
    server.close()
  }
}

const HOUR = { type: 'ephemeral', ttl: '1h' }
// What Claude Code sends where it doesn't ask for an hour (on an API key, say):
// the API's 5 minutes.
const PLAIN = { type: 'ephemeral' }

test("an upstream that writes 5 minutes for an hour is counted at 5 minutes until it writes an hour", async () => {
  await withProxy(async ({ dir, err, send }) => {
    const flagged = () => {
      const states = path.join(dir, 'state')
      const f = readdirSync(states).find((n) => n.endsWith('.json') && !n.includes('.journal') && !n.includes('.ids') && n !== 'unreported.json')!
      return JSON.parse(readFileSync(path.join(states, f), 'utf8')).oneHourIgnored === true
    }
    const seen = (r: any) => [r.ttl, r.writtenTokens5m, r.writtenTokens60m, flagged()]
    // No breakdown: counted at the hour asked for, and logged so.
    assert.deepEqual(seen(await send(HOUR, undefined)), [3600, 0, 1000, false])
    // Only 5-minute writes: this request and the next are counted at 5 minutes.
    assert.deepEqual(seen(await send(HOUR, { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 0 })), [300, 1000, 0, true])
    assert.match(err(), /upstream wrote 5-minute cache entries where its requests ask for an hour/)
    assert.deepEqual(seen(await send(HOUR, undefined)), [300, 1000, 0, true])
    // 1-hour writes again: back to the hour.
    assert.deepEqual(seen(await send(HOUR, { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1000 })), [3600, 0, 1000, false])
    assert.match(err(), /upstream writes 1-hour cache entries again/)
  })
})

// Unmarked breakpoints are 5 minutes, which the costs must not take as the
// --cache-ttl-seconds cap (an hour by default): a replay that did made every
// pause under an hour warm, and its savings falsely negative.
test('stats-from-logs replays requests with unmarked breakpoints at 5 minutes, from old logs too', async () => {
  await withProxy(async ({ dir, send }) => {
    const five = { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 0 }
    assert.equal((await send(PLAIN, five)).ttl, 300)
    await send(PLAIN, five)
    const [session] = readdirSync(path.join(dir, 'logs'))
    const events = path.join(dir, 'logs', session, 'step_events.jsonl')
    // The TTLs the script journals: it writes the journal under $TMPDIR.
    const replayed = () => {
      const tmp = mkdtempSync(path.join(dir, 'tmp-'))
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/stats-from-logs.ts'), path.join(dir, 'logs', session), '--check-journal'], { env: { ...process.env, TMPDIR: tmp }, encoding: 'utf8' })
      assert.equal(r.status, 0, r.stderr)
      const [j] = readdirSync(tmp)
      return [...replay(path.join(tmp, j, 'journal.jsonl'))].map((s) => s.ttl)
    }
    assert.deepEqual(replayed(), [300, 300])
    // Logs from before request lines held the TTL: it's read from the breakpoints.
    const lines = readFileSync(events, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    writeFileSync(events, lines.map(({ ttl, ...e }) => JSON.stringify(e)).join('\n') + '\n')
    assert.ok(!readFileSync(events, 'utf8').includes('"ttl"'))
    assert.deepEqual(replayed(), [300, 300])
  })
})
