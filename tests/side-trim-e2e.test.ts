// Claude Code's side requests (its prompt suggestion, its recap) end to end:
// the real proxy, in front of a stand-in upstream. A side request copies the
// conversation and adds an ask, and its breakpoints ask for no hour, so it
// writes 5-minute entries the conversation's next request, at an hour, doesn't
// read. A trim come due on one is held for the next request of the
// conversation's own, which weighs it at the conversation's TTL.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')

const HOUR = { type: 'ephemeral', ttl: '1h' }
const PLAIN = { type: 'ephemeral' }
const BIG = 40_000

// Answers each request with the next reply queued, and keeps what it was sent.
async function upstream(): Promise<{ url: string; close(): void; asked: any[]; replies: any[][] }> {
  const asked: any[] = []
  const replies: any[][] = []
  const server: Server = createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => (raw += d))
    req.on('end', () => {
      const body = JSON.parse(raw)
      asked.push(body)
      const content = replies.shift() ?? [{ type: 'text', text: 'ok' }]
      const tool = content.some((b) => b.type === 'tool_use')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: body.model, content, stop_reason: tool ? 'tool_use' : 'end_turn', usage: { input_tokens: Math.ceil(raw.length / 4), output_tokens: 20 } }))
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const { port } = server.address() as { port: number }
  return { url: `http://127.0.0.1:${port}`, close: () => server.close(), asked, replies }
}

const lines = (dir: string) => {
  const logs = path.join(dir, 'logs')
  if (!existsSync(logs)) return []
  return readdirSync(logs).flatMap((key) => {
    const file = path.join(logs, key, 'step_events.jsonl')
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(0, -1).map((l) => JSON.parse(l)) : []
  })
}

async function until(done: () => boolean, what: string) {
  for (let t = 0; !done(); t++) {
    if (t === 800) throw new Error(`timed out waiting for ${what}`)
    await new Promise((ok) => setTimeout(ok, 25))
  }
}

type Proxy = { dir: string; asked: any[]; replies: any[][]; send: (msgs: any[]) => Promise<any> }

// Runs `fn` against a proxy dropping tool calls `eligible_after` old.
async function withProxy(eligible_after: string, fn: (p: Proxy) => Promise<void>) {
  const dir = mkdtempSync(path.join(tmpdir(), 'side-trim-e2e-'))
  const up = await upstream()
  const policy = path.join(dir, 'policy.json')
  writeFileSync(policy, JSON.stringify({ before_autocompact_rules: [], conversation_shaver_rules: { tool: [{ action: 'drop', eligible_after }] }, tool_shaver_rules: { claude: [] }, skill_shaver_rules: [] }))
  const env = { ...process.env, HOME: dir }
  delete env.CLAUDE_CONFIG_DIR
  const child = spawn(process.execPath, [path.join(ROOT, 'src/server.ts'), '--port', '0', '--upstream', up.url, '--dir', dir, '--no-price-feed', '--policy', policy, '--log-step-events'], { stdio: ['ignore', 'ignore', 'pipe'], env })
  let err = ''
  const exited = new Promise((ok) => child.on('exit', ok))
  try {
    const url = await new Promise<string>((ok, fail) => {
      child.stderr!.on('data', (d) => { err += d; const m = err.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/); if (m) ok(m[1]) })
      child.on('exit', (code) => fail(new Error(`the proxy exited (${code}): ${err}`)))
    })
    const send = async (msgs: any[]) => {
      const n = lines(dir).filter((l) => l.event === 'request').length
      const r = await fetch(`${url}/v1/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-claude-code-session-id': 's1' },
        body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 1000, system: [{ type: 'text', text: 'You are Claude Code.' }], tools: [{ name: 'Read', description: 'Reads a file.', input_schema: { type: 'object', properties: {} } }], messages: msgs }),
      })
      assert.equal(r.status, 200)
      const { content } = await r.json()
      await until(() => lines(dir).filter((l) => l.event === 'request').length > n, 'the request line')
      return content
    }
    await fn({ dir, asked: up.asked, replies: up.replies, send })
  } catch (e) {
    throw new Error(`${e}\n${err}`)
  } finally {
    child.kill()
    up.close()
    await exited
  }
}

// The messages with the last one's last block marked `mark`.
const marked = (msgs: any[], mark: object) => {
  const last = msgs.at(-1)
  return [...msgs.slice(0, -1), { ...last, content: [...last.content.slice(0, -1), { ...last.content.at(-1), cache_control: mark }] }]
}
const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] })
const hasResult = (body: any) => body.messages.some((m: any) => Array.isArray(m.content) && m.content.some((b: any) => b.type === 'tool_result'))

// The trim of the first turn's call comes due only with the second turn's
// reply, so on the suggestion that follows it. The suggestion is sent as the
// conversation was, reading its hour's entries, and its marks on the reply, as
// Claude Code puts them; the next request is the one that drops the call.
test('a trim come due on a side request is held for the next request of the conversation', async () => {
  await withProxy('1 requests', async ({ dir, asked, replies, send }) => {
    const h: any[] = [user('Read the file.')]
    replies.push([{ type: 'tool_use', id: 't1', name: 'Read', input: {} }], [{ type: 'text', text: 'Done.' }], [{ type: 'text', text: 'Sure.' }])
    h.push({ role: 'assistant', content: await send(marked(h, HOUR)) })
    h.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x'.repeat(BIG) }] })
    h.push({ role: 'assistant', content: await send(marked(h, HOUR)) })
    h.push(user('Thanks.'))
    h.push({ role: 'assistant', content: await send(marked(h, HOUR)) })
    await send([...marked(h, PLAIN), user('[SUGGESTION MODE: Suggest what the user might type next.]')])
    h.push(user('Next.'))
    await send(marked(h, HOUR))
    assert.deepEqual(asked.map(hasResult), [false, true, true, true, false])
    const requests = lines(dir).filter((l) => l.event === 'request')
    assert.deepEqual(requests.map((l) => l.trimmedEnd.tools), [0, 0, 0, 0, 1])
    // The suggestion read what the hour's request before it wrote.
    assert.ok(requests[3].predictedCachedChars >= BIG, JSON.stringify(requests[3]))
  })
})

// Moves the conversation's cache entries `ms` into the past.
const backdate = (dir: string, ms: number) => {
  for (const f of readdirSync(path.join(dir, 'state')).filter((f) => f.endsWith('.json') && f !== 'unreported.json')) {
    const file = path.join(dir, 'state', f)
    const s = JSON.parse(readFileSync(file, 'utf8'))
    if (!s.cached) continue
    for (const h of Object.keys(s.cached)) s.cached[h][0] -= ms
    writeFileSync(file, JSON.stringify(s))
  }
}

// Each entry lasts the TTL it was written at, whatever the request reading
// it asks for: the hour's entries are read by a suggestion 10 minutes on,
// and the suggestion's 5-minute entry, on the reply, is gone 10 minutes later
// for the next prompt's request, at an hour.
test('a cache entry lasts the TTL it was written at', async () => {
  await withProxy('100 turns', async ({ dir, replies, send }) => {
    const h: any[] = [user('y'.repeat(BIG))]
    replies.push([{ type: 'text', text: 'Hi.' }], [{ type: 'text', text: 'z'.repeat(BIG) }])
    h.push({ role: 'assistant', content: await send(marked(h, HOUR)) })
    h.push(user('Thanks.'))
    h.push({ role: 'assistant', content: await send(marked(h, HOUR)) })
    backdate(dir, 10 * 60_000)
    await send([...marked(h, PLAIN), user('[SUGGESTION MODE: Suggest what the user might type next.]')])
    backdate(dir, 10 * 60_000)
    h.push(user('Next.'))
    await send(marked(h, HOUR))
    const [, , side, next] = lines(dir).filter((l) => l.event === 'request').map((l) => l.predictedCachedChars)
    assert.ok(side >= BIG, `the suggestion reads the hour's entries: ${side} (next: ${next})`)
    assert.ok(next >= BIG && next < 2 * BIG, `the next request reads the hour's entries, not the suggestion's: ${next}`)
  })
})

// A read refreshes an entry for the TTL it was written at, not the reader's:
// a 5-minute entry that a request at an hour reads is gone 6 minutes later,
// as the API does (local/notes.md, 2026-10-18).
test("a cache entry read at a longer TTL keeps its own", async () => {
  await withProxy('100 turns', async ({ dir, send }) => {
    const h: any[] = [user('y'.repeat(BIG))]
    await send(marked(h, PLAIN))
    backdate(dir, 2 * 60_000)
    await send(marked(h, HOUR))
    backdate(dir, 6 * 60_000)
    await send(marked(h, HOUR))
    const [, read, after] = lines(dir).filter((l) => l.event === 'request').map((l) => l.predictedCachedChars)
    assert.ok(read >= BIG, `the hour's request reads the 5-minute entry: ${read}`)
    assert.equal(after, 0, 'which still expires 5 minutes after that read')
  })
})

// Cross-TTL rules as the prompt-caching docs give them: "A hit on an entry
// cached with a 5-minute TTL doesn't count if a 1-hour cache_control block
// after it is a cache miss". Each shape is one checked against the API; it gives the message characters the
// last request is predicted to read, with P1, Q, P2 and P3 BIG characters
// each, in one user message after the conversation's first exchange, `mark`
// on the blocks that have one.
const M5 = PLAIN
const blocksOf = (parts: Array<[string, object?]>) => [user('Go.'), { role: 'assistant', content: [{ type: 'text', text: 'Ok.' }] }, { role: 'user', content: parts.map(([t, mark]) => ({ type: 'text', text: t.repeat(BIG), ...(mark && { cache_control: mark }) })) }]
async function lastRead(steps: Array<Array<[string, object?]> | number>): Promise<number> {
  let read = -1
  await withProxy('100 turns', async ({ dir, send }) => {
    for (const s of steps) {
      if (typeof s === 'number') backdate(dir, s * 60_000)
      else await send(blocksOf(s))
    }
    read = lines(dir).filter((l) => l.event === 'request').at(-1).predictedCachedChars
  })
  return read
}

test('a 1-hour request reads a 5-minute entry only on its last breakpoint', async () => {
  // A: its breakpoint past the entry: nothing.
  assert.ok((await lastRead([[['a', M5]], [['a'], ['b', HOUR]]])) < BIG, 'A')
  // A1: its breakpoint on the entry: read.
  assert.ok((await lastRead([[['a', M5]], [['a', HOUR]]])) >= BIG, 'A1')
  // M: a breakpoint on the entry, and a later one, past it: nothing.
  assert.ok((await lastRead([[['a', M5]], [['a', HOUR], ['b', HOUR]]])) < BIG, 'M')
  // D: a 5-minute breakpoint after it, none at an hour: read.
  assert.ok((await lastRead([[['a', M5]], [['a', HOUR], ['b', M5]]])) >= BIG, 'D')
})

test('a 1-hour request past a 5-minute entry reads the 1-hour one before it', async () => {
  // H: P1 at an hour, Q at 5 minutes after it, then a 1-hour request past Q.
  const h = await lastRead([[['a', HOUR]], [['a'], ['q', M5]], [['a'], ['q'], ['b', HOUR]]])
  assert.ok(h >= BIG && h < 2 * BIG, `H: ${h}`)
  // N: as H, with 1-hour breakpoints on P1 and Q too.
  const n = await lastRead([[['a', HOUR]], [['a'], ['q', M5]], [['a', HOUR], ['q', HOUR], ['b', HOUR]]])
  assert.ok(n >= BIG && n < 2 * BIG, `N: ${n}`)
  // Which wrote Q again, at an hour: it's read 10 minutes on.
  const q = await lastRead([[['a', HOUR]], [['a'], ['q', M5]], [['a', HOUR], ['q', HOUR], ['b', HOUR]], 10, [['a'], ['q'], ['c', M5]]])
  assert.ok(q >= 2 * BIG, `N, then: ${q}`)
})

// G, a 5-minute entry a 1-hour request reads, is the test above.
test("a 1-hour entry read by a 5-minute request keeps its hour", async () => {
  // F: a 1-hour entry read by a 5-minute request 55 minutes on is read 10 minutes after that.
  assert.ok((await lastRead([[['a', HOUR]], 55, [['a'], ['b', M5]], 10, [['a'], ['c', M5]]])) >= BIG, 'F')
})
