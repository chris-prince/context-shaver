import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Cost } from '../src/cost.ts'
import { fetchBound } from '../src/binding.ts'
import { fetchMarked } from '../src/breakpoints.ts'
import { policyHash, sessionIn, Unreported, validPrefix } from '../src/gateway.ts'
import type { Policy } from '../src/policy.ts'

const cost = (without: number, actual: number): Cost => ({ without, actual, saved: {}, compactions: 0, waitMs: 0 })
const H = 'x-test-shaver'

test("a policy's hash is of what it says, not its layout or its optimized lists", () => {
  const p = { conversation_shaver_rules: { tool: [{ action: 'drop', after: '2 turns' }] }, force_trim_before_autocompact: true } as unknown as Policy
  const reordered = { force_trim_before_autocompact: true, conversation_shaver_rules: { tool: [{ after: '2 turns', action: 'drop' }] } } as unknown as Policy
  assert.equal(policyHash(p), policyHash(reordered))
  assert.equal(policyHash(p), policyHash({ ...p, tool_shaver_rules: { claude: [{ tool: 'X', action: 'defer' }] }, skill_shaver_rules: [{ skill: 'y' }] } as unknown as Policy))
  assert.notEqual(policyHash(p), policyHash({ ...p, force_trim_before_autocompact: false } as Policy))
  assert.match(policyHash(p), /^[0-9a-f]{12}$/)
})

test('what a session has yet to report, by model, is reported once', () => {
  const u = new Unreported(H)
  u.accrue('s', 'opus', cost(1, 0.5), cost(1.3, 0.6))
  u.accrue('s', 'opus', cost(0, 0), cost(0.2, 0.2))
  u.accrue('s', 'haiku', cost(0, 0), cost(0.01, 0.01))
  assert.deepEqual(u.report('s', 'opus'), { [`${H}-list-cost-usd`]: '0.30000000', [`${H}-list-savings-estimated-usd`]: '0.20000000' })
  assert.deepEqual(u.report('s', 'opus'), {})
  assert.deepEqual(u.report('other', 'haiku'), {})
  assert.equal(u.report('s', 'haiku')[`${H}-list-cost-usd`], '0.01000000')
})

test('a summary fork is cost and negative saving; an unpriced or sessionless cost, nothing', () => {
  const u = new Unreported(H)
  u.accrueFork('s', 'opus', 0.05)
  assert.deepEqual(u.report('s', 'opus'), { [`${H}-list-cost-usd`]: '0.05000000', [`${H}-list-savings-estimated-usd`]: '-0.05000000' })
  u.accrue('s', 'opus', cost(1, 1), undefined)
  u.accrue(undefined, 'opus', cost(0, 0), cost(1, 1))
  assert.deepEqual(u.report('s', 'opus'), {})
})

test("a conversation's session is the session ID its key starts with, or the key", () => {
  const id = '00000000-0000-4000-8000-000000000001'
  assert.equal(sessionIn(`claude-${id}-main-12601842`), `claude-${id}`)
  assert.equal(sessionIn(`claude-${id}-a1b2c3-12601842`), `claude-${id}`)
  assert.equal(sessionIn(`codex-${id}-05bf7731`), `codex-${id}`)
  assert.equal(sessionIn('opencode-05bf7731'), 'opencode-05bf7731')
})

test('what is unreported survives a restart, once: saved at exit, read and deleted at startup', () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'gateway-')), 'unreported.json')
  const before = new Unreported(H)
  before.accrue('s', 'opus', cost(0, 0), cost(0.3, 0.1))
  before.save(file)
  const after = new Unreported(H)
  after.load(file)
  assert.ok(!existsSync(file), 'read once: a crash after startup leaves nothing to report twice')
  assert.deepEqual(after.report('s', 'opus'), { [`${H}-list-cost-usd`]: '0.10000000', [`${H}-list-savings-estimated-usd`]: '0.20000000' })
  new Unreported(H).save(file)
  assert.ok(!existsSync(file), 'nothing unreported, no file')
})

// Two proxies on one state folder: what the second saves is added to what the
// first did, not written over it.
test('two proxies saving to one file sum what each had unreported', () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'gateway-')), 'unreported.json')
  const a = new Unreported(H)
  const b = new Unreported(H)
  a.accrue('s', 'opus', cost(0, 0), cost(0.3, 0.1))
  b.accrue('s', 'opus', cost(0, 0), cost(0.6, 0.2))
  b.accrue('t', 'opus', cost(0, 0), cost(0.05, 0.05))
  a.save(file)
  b.save(file)
  const next = new Unreported(H)
  next.load(file)
  assert.deepEqual(next.report('s', 'opus'), { [`${H}-list-cost-usd`]: '0.30000000', [`${H}-list-savings-estimated-usd`]: '0.60000000' })
  assert.equal(next.report('t', 'opus')[`${H}-list-cost-usd`], '0.05000000')
})

test('a file cut short is read as nothing, and deleted', () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'gateway-')), 'unreported.json')
  writeFileSync(file, '[["s\\u0000opus",{"cost":')
  const u = new Unreported(H)
  u.load(file)
  assert.deepEqual(u.report('s', 'opus'), {})
  assert.ok(!existsSync(file))
})

test('a prefix must make valid header names', () => {
  for (const p of ['x-shaver', 'X_Shaver.1']) assert.ok(validPrefix(p), p)
  for (const p of ['x shaver', 'x:shaver', 'x-shaver\n', 'é']) assert.ok(!validPrefix(p), p)
})

// The senders that send a request again after a refusal put the reported
// amounts on their first send only, so a gateway counts them once.
async function refusingOnce(): Promise<{ url: string; got: IncomingHttpHeaders[]; close: () => void }> {
  const got: IncomingHttpHeaders[] = []
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      got.push(req.headers)
      if (got.length === 1) {
        res.writeHead(400, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'block_binding prompt_cache_breakpoint refused for the test' } }))
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, got, close: () => server.close() }
}

const once = { [`${H}-list-cost-usd`]: '0.10000000' }

test("fetchMarked's resend without breakpoints doesn't report again", async () => {
  const up = await refusingOnce()
  try {
    const body = JSON.stringify({ model: 'gpt-test', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'a', prompt_cache_breakpoint: {} }] }] })
    const r = await fetchMarked(up.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body }, once)
    assert.equal(r.status, 200)
    assert.equal(up.got.length, 2)
    assert.equal(up.got[0][`${H}-list-cost-usd`], '0.10000000')
    assert.equal(up.got[1][`${H}-list-cost-usd`], undefined)
  } finally {
    up.close()
  }
})

test("fetchBound's resend without drop_block doesn't report again", async () => {
  const up = await refusingOnce()
  try {
    const thought = { role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 's' }, { type: 'text', text: 'x' }] }
    const body = JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 10, messages: [{ role: 'user', content: 'a' }, thought, { role: 'user', content: 'b' }] })
    const r = await fetchBound(up.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body }, true, once)
    assert.equal(r.status, 200)
    assert.equal(up.got.length, 2)
    assert.equal(up.got[0][`${H}-list-cost-usd`], '0.10000000')
    assert.equal(up.got[1][`${H}-list-cost-usd`], undefined)
  } finally {
    up.close()
  }
})
