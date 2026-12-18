// The gateway headers, end to end (gateway.ts): asked for, each response's
// report (the proxy's version, its model, the policy its request went with,
// and what it cost and saved) goes on its session's next send, from
// whichever conversation, once; a request sent again after a refusal carries
// the refusal's, with no amounts; another session carries none of it;
// passthrough reports the same way, with no amounts; and unasked, nothing is
// sent.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import { copyFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spent } from '../src/cost.ts'
import { loadPolicy } from '../src/policy.ts'
import { policyHash } from '../src/gateway.ts'

const ROOT = path.join(import.meta.dirname, '..')
const USAGE = { input_tokens: 7, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 }
const H = 'x-test-shaver'

// An upstream that refuses, once, a request whose last prompt says REFUSE.
type Got = { body: string; headers: IncomingHttpHeaders }
async function upstream() {
  const got: Got[] = []
  const refused = new Set<string>()
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      got.push({ body, headers: req.headers })
      const marker = body.match(/REFUSE \w+/)?.[0]
      if (marker && !refused.has(marker)) {
        refused.add(marker)
        res.writeHead(400, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'refused for the test' } }))
      }
      let model: string
      try {
        model = JSON.parse(body).model
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' })
        return res.end('{}')
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
      event('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model, content: [], usage: USAGE } })
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'from upstream' } })
      event('content_block_stop', { index: 0 })
      event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } })
      event('message_stop', {})
      res.end()
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, got, close: () => server.close() }
}

function start(up: string, dir: string, policy: string, mode: string, prefix?: string, flags: string[] = []): { child: ChildProcess; url: Promise<string> } {
  const env: NodeJS.ProcessEnv = { ...process.env, SHAVER_MODE: mode }
  if (prefix) env.SHAVER_SEND_HTTP_HEADERS_WITH_PREFIX = prefix
  else delete env.SHAVER_SEND_HTTP_HEADERS_WITH_PREFIX
  const child = spawn(process.execPath, [path.join(ROOT, 'src/server.ts'), '--port', '0', '--upstream', up, '--dir', dir, '--no-price-feed', '--policy', policy, ...flags], { stdio: ['ignore', 'ignore', 'pipe'], env })
  let err = ''
  const url = new Promise<string>((ok) => child.stderr!.on('data', (c) => {
    err += c
    const m = err.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)
    if (m) ok(m[1])
  }))
  return { child, url }
}

// Claude Code names its session in the body's metadata (harness.ts).
const body = (last: string, session: string | undefined, model = 'claude-opus-5-5', start = 'start') => JSON.stringify({
  model, max_tokens: 10, stream: true, system: 'sys',
  ...(session && { metadata: { user_id: JSON.stringify({ session_id: session }) } }),
  tools: [{ name: 'Read', description: 'reads', input_schema: { type: 'object' } }],
  messages: [
    { role: 'user', content: [{ type: 'text', text: start }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'Read', input: { file: 'a' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'x'.repeat(4000) }] },
    { role: 'assistant', content: [{ type: 'text', text: 'read it' }] },
    { role: 'user', content: [{ type: 'text', text: last }] },
  ],
})

// The request the upstream got whose last prompt was `last`, by attempt.
const sentWith = (got: Got[], last: string) => got.filter((g) => JSON.parse(g.body).messages.at(-1).content.at(-1).text === last)
const costOf = (g: Got) => g.headers[`${H}-list-cost-usd`]
const carrier = (g: Got) => g.headers[`${H}-carrier-request-id`]
const named = (g: Got) => g.headers[`${H}-request-id`]
const listPrice = (model: string) => spent(model, undefined, USAGE).toFixed(8)

type Send = (last: string, h: Record<string, string>, model?: string, start?: string) => Promise<Response>
async function withProxy(mode: string, prefix: string | undefined, run: (send: Send, got: Got[], policy: string, url: string) => Promise<void>, flags: string[] = []) {
  const up = await upstream()
  const dir = mkdtempSync(path.join(tmpdir(), 'gateway-e2e-'))
  const policy = path.join(dir, 'policy.json')
  copyFileSync(path.join(ROOT, 'policy.stock.json'), policy)
  const p = start(up.url, dir, policy, mode, prefix, flags)
  try {
    const url = await p.url
    const send: Send = async (last, h, model, start) => {
      const r = await fetch(`${url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: body(last, h['x-claude-code-session-id'], model, start) })
      await r.text()
      return r
    }
    await run(send, up.got, policy, url)
  } finally {
    p.child.kill()
    up.close()
  }
}

const SESSION = { 'x-claude-code-session-id': '00000000-0000-4000-8000-000000000001' }
const OTHER = { 'x-claude-code-session-id': '00000000-0000-4000-8000-000000000002' }

test("a session's next send carries each response's report, once, naming its model", async () => {
  await withProxy('', H, async (send, got, policy) => {
    await send('first', SESSION)
    const [first] = sentWith(got, 'first')
    assert.ok(!Object.keys(first.headers).some((k) => k.startsWith(H) && k !== `${H}-carrier-request-id`), 'nothing to report before an answer')
    // Each send names itself; a report names the send it's of.
    assert.match(String(carrier(first)),/^claude-00000000-0000-4000-8000-000000000001-main-[0-9a-f]{8}\.r\d+$/)

    // Another conversation in the session (its own first message) carries the
    // first's report: its version and policy, and its cost at the list price
    // of the usage the API gave.
    await send('second', SESSION, undefined, 'another start')
    const [second] = sentWith(got, 'second')
    assert.equal(second.headers[`${H}-policy-hash`], policyHash(loadPolicy(policy)!))
    assert.match(String(second.headers[`${H}-version-hash`]), /^[0-9a-f]{8}|unknown/)
    assert.equal(second.headers[`${H}-model`], 'claude-opus-5-5')
    assert.equal(costOf(second), listPrice('claude-opus-5-5'))
    assert.match(String(second.headers[`${H}-list-savings-estimated-usd`]), /^-?\d+\.\d{8}$/)
    assert.equal(named(second), carrier(first))
    assert.ok(carrier(second) && carrier(second) !== carrier(first), 'another conversation, another ID')

    // Another session doesn't carry it. Another model's request does, naming
    // the model the report is of, and its own report goes on the next send,
    // whatever that's model.
    await send('elsewhere', OTHER)
    assert.equal(costOf(sentWith(got, 'elsewhere')[0]), undefined)
    await send('sonnet', SESSION, 'claude-sonnet-5-5')
    const [sonnet] = sentWith(got, 'sonnet')
    assert.equal(sonnet.headers[`${H}-model`], 'claude-opus-5-5')
    assert.equal(costOf(sonnet), listPrice('claude-opus-5-5'))
    await send('opus again', SESSION)
    const [opus] = sentWith(got, 'opus again')
    assert.equal(opus.headers[`${H}-model`], 'claude-sonnet-5-5')
    assert.equal(costOf(opus), listPrice('claude-sonnet-5-5'))
    assert.equal(named(opus), carrier(sonnet))

    // A refused request's first try carries the answer before it; its second,
    // the refusal's report, which has no amounts.
    await send('REFUSE once', SESSION)
    const tries = sentWith(got, 'REFUSE once')
    assert.equal(tries.length, 2)
    assert.equal(costOf(tries[0]), listPrice('claude-opus-5-5'))
    assert.equal(tries[1].headers[`${H}-policy-hash`], policyHash(loadPolicy(policy)!))
    assert.equal(costOf(tries[1]), undefined)
    // Both tries, the second sent as it came, are one prepared request: one
    // ID, which the refusal's report names.
    assert.equal(named(tries[0]), carrier(opus))
    assert.equal(carrier(tries[1]), carrier(tries[0]))
    assert.equal(named(tries[1]), carrier(tries[0]))
  })
})

test('the policy hash is of the logging in effect, so a flag that overrides the policy changes it', async () => {
  await withProxy('', H, async (send, got, policy) => {
    await send('first', SESSION)
    await send('second', SESSION, undefined, 'another start')
    const [second] = sentWith(got, 'second')
    assert.equal(loadPolicy(policy)!.log_step_events, false)
    assert.equal(second.headers[`${H}-policy-hash`], policyHash({ ...loadPolicy(policy)!, log_step_events: true }))
    assert.notEqual(second.headers[`${H}-policy-hash`], policyHash(loadPolicy(policy)!))
  }, ['--log-step-events'])
})

test("passthrough reports as shaving does, a response late, with no amounts; its body goes as it came", async () => {
  await withProxy('passthrough', H, async (send, got) => {
    await send('one', SESSION)
    await send('two', SESSION)
    const [one] = sentWith(got, 'one')
    const [two] = sentWith(got, 'two')
    assert.ok(!Object.keys(one.headers).some((k) => k.startsWith(H) && k !== `${H}-carrier-request-id`), 'nothing to report before an answer')
    assert.match(String(carrier(one)), /\.r\d+$/)
    assert.equal(two.headers[`${H}-policy-hash`], 'passthrough')
    assert.equal(two.headers[`${H}-model`], 'claude-opus-5-5')
    assert.equal(named(two), carrier(one))
    assert.ok(carrier(two) && carrier(two) !== carrier(one))
    assert.equal(costOf(two), undefined)
    assert.equal(two.headers[`${H}-list-savings-estimated-usd`], undefined)
    assert.equal(two.body, body('two', SESSION['x-claude-code-session-id']))
  })
})

test('passthrough sends a request it cannot read as it came, without headers of its own', async () => {
  await withProxy('passthrough', H, async (_send, got, _policy, url) => {
    const r = await fetch(`${url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' })
    await r.arrayBuffer()
    assert.equal(got.length, 1)
    assert.equal(got[0].body, '{not json')
    assert.ok(!Object.keys(got[0].headers).some((k) => k.startsWith(H)), Object.keys(got[0].headers).join())
  })
})

test('with no prefix set, no headers are sent', async () => {
  await withProxy('', undefined, async (send, got) => {
    await send('one', SESSION)
    await send('two', SESSION)
    assert.equal(got.length, 2)
    for (const g of got) assert.ok(!Object.keys(g.headers).some((k) => k.includes('-hash') || k.endsWith('-usd')), Object.keys(g.headers).join())
  })
})

// What a session has yet to report outlives the proxy: saved when it stops,
// by run-proxy's shutdown or a signal, and carried by the next proxy's first
// request from the session.
for (const how of ['shutdown', 'SIGTERM'] as const) {
  test(`what is unreported survives a restart by ${how}`, async () => {
    const up = await upstream()
    const dir = mkdtempSync(path.join(tmpdir(), 'gateway-e2e-'))
    const policy = path.join(dir, 'policy.json')
    copyFileSync(path.join(ROOT, 'policy.stock.json'), policy)
    const send = (url: string, last: string) => fetch(`${url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', ...SESSION }, body: body(last, SESSION['x-claude-code-session-id']) }).then((r) => r.text())
    const first = start(up.url, dir, policy, '', H)
    try {
      await send(await first.url, 'before')
      const exited = new Promise((ok) => first.child.on('exit', ok))
      if (how === 'SIGTERM') first.child.kill('SIGTERM')
      else await fetch(`${await first.url}/shaver/shutdown`, { method: 'POST', headers: { 'x-shaver': 'shutdown' } }).then((r) => r.text())
      await exited
      const second = start(up.url, dir, policy, '', H)
      try {
        await send(await second.url, 'after')
        assert.equal(costOf(sentWith(up.got, 'after')[0]), listPrice('claude-opus-5-5'))
      } finally {
        second.child.kill()
      }
    } finally {
      first.child.kill()
      up.close()
    }
  })
}

test('a prefix that makes no valid header name stops the proxy at startup', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gateway-e2e-'))
  const p = start('http://127.0.0.1:9', dir, path.join(dir, 'none.json'), '', 'x shaver')
  const code = await new Promise((ok) => p.child.on('exit', ok))
  assert.equal(code, 1)
})
