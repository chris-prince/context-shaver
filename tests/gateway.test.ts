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
  const p = { conversation_shaver_rules: { tool: [{ action: 'drop', after: '2 turns' }] }, before_autocompact_rules: true } as unknown as Policy
  const reordered = { before_autocompact_rules: true, conversation_shaver_rules: { tool: [{ after: '2 turns', action: 'drop' }] } } as unknown as Policy
  assert.equal(policyHash(p), policyHash(reordered))
  assert.equal(policyHash(p), policyHash({ ...p, tool_shaver_rules: { claude: [{ tool: 'X', action: 'defer' }] }, skill_shaver_rules: [{ skill: 'y' }] } as unknown as Policy))
  assert.notEqual(policyHash(p), policyHash({ ...p, before_autocompact_rules: false } as Policy))
  assert.match(policyHash(p), /^[0-9a-f]{12}$/)
})

const report = (policy: string, cost?: string, savings?: string, model = 'opus') => ({
  [`${H}-version-hash`]: 'v1', [`${H}-policy-hash`]: policy, [`${H}-model`]: model,
  ...(cost && { [`${H}-list-cost-usd`]: cost }), ...(savings && { [`${H}-list-savings-estimated-usd`]: savings }),
})

// One queue a session, whatever the models: a report names its own model,
// for whichever of the session's requests carries it.
test("each response's report goes out once, oldest first, by session, naming its model", () => {
  const u = new Unreported(H, 'v1', 'hash1')
  u.accrue('s', 'opus', 'hash1', cost(1, 0.5), cost(1.3, 0.6))
  u.refused('s', 'opus', 'hash1')
  u.accrue('s', 'haiku', 'hash1', cost(0, 0), cost(0.01, 0.01))
  u.accrue('s', 'opus', 'frozen', cost(0, 0), cost(0.2, 0.2))
  assert.deepEqual(u.report('s'), report('hash1', '0.10000000', '0.20000000'))
  assert.deepEqual(u.report('s'), report('hash1'), 'a refusal: its state, no amounts')
  assert.deepEqual(u.report('s'), report('hash1', '0.01000000', '0.00000000', 'haiku'))
  assert.deepEqual(u.report('s'), report('frozen', '0.20000000', '0.00000000'))
  assert.deepEqual(u.report('s'), {})
  assert.deepEqual(u.report('other'), {})
})

test("a summary fork is cost and negative saving under the policy; an unpriced answer, a report with no amounts; a sessionless one, nothing", () => {
  const u = new Unreported(H, 'v1', 'hash1')
  u.accrueFork('s', 'opus', 0.05)
  assert.deepEqual(u.report('s'), report('hash1', '0.05000000', '-0.05000000'))
  u.accrue('s', 'opus', 'frozen', cost(1, 1), undefined)
  assert.deepEqual(u.report('s'), report('frozen'))
  // An answer counted as unpriced has no amounts, though it added $0; the
  // priced one after it has its own.
  u.accrue('s', 'm', 'hash1', cost(1, 1), { ...cost(1, 1), unpriced: 1 })
  assert.deepEqual(u.report('s'), report('hash1', undefined, undefined, 'm'))
  u.accrue('s', 'opus', 'hash1', { ...cost(1, 1), unpriced: 1 }, { ...cost(1.5, 1.2), unpriced: 1 })
  assert.deepEqual(u.report('s'), report('hash1', '0.20000000', '0.30000000'))
  u.accrue(undefined, 'opus', 'hash1', cost(0, 0), cost(1, 1))
  u.refused(undefined, 'opus', 'hash1')
  assert.deepEqual(u.report('s'), {})
})

test("a report names the send it's of, by its request ID; a send names itself", () => {
  const u = new Unreported(H, 'v1', 'hash1')
  u.accrue('s', 'opus', 'hash1', cost(0, 0), cost(0.1, 0.1), 'k.r3')
  u.refused('s', 'opus', 'hash1', 'k.r4')
  u.accrueFork('s', 'opus', 0.05, 'k.r5')
  u.accrue('s', 'opus', 'frozen', cost(0, 0), cost(0.1, 0.1))
  assert.equal(u.report('s')[`${H}-request-id`], 'k.r3')
  assert.equal(u.report('s')[`${H}-request-id`], 'k.r4')
  assert.equal(u.report('s')[`${H}-request-id`], 'k.r5')
  assert.ok(!(`${H}-request-id` in u.report('s')), 'a send with no ID: none')
  assert.deepEqual(u.carrier('k.r6'), { [`${H}-carrier-request-id`]: 'k.r6' })
  assert.deepEqual(u.carrier(undefined), {})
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
  const before = new Unreported(H, 'v1', 'hash1')
  before.accrue('s', 'opus', 'hash1', cost(0, 0), cost(0.3, 0.1))
  before.save(file)
  const after = new Unreported(H, 'v2', 'hash2')
  after.load(file)
  assert.ok(!existsSync(file), 'read once: a crash after startup leaves nothing to report twice')
  assert.deepEqual(after.report('s'), report('hash1', '0.10000000', '0.20000000'), 'the version and policy it was sent with')
  new Unreported(H, 'v1', 'hash1').save(file)
  assert.ok(!existsSync(file), 'nothing unreported, no file')
})

// Two proxies on one state folder: what the second saves is added to what the
// first did, not written over it.
test('two proxies saving to one file keep what each had unreported', () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'gateway-')), 'unreported.json')
  const a = new Unreported(H, 'v1', 'hash1')
  const b = new Unreported(H, 'v1', 'hash1')
  a.accrue('s', 'opus', 'hash1', cost(0, 0), cost(0.3, 0.1))
  b.accrue('s', 'opus', 'hash1', cost(0, 0), cost(0.6, 0.2))
  b.accrue('t', 'opus', 'hash1', cost(0, 0), cost(0.05, 0.05))
  a.save(file)
  b.save(file)
  const next = new Unreported(H, 'v1', 'hash1')
  next.load(file)
  assert.deepEqual(next.report('s'), report('hash1', '0.10000000', '0.20000000'))
  assert.deepEqual(next.report('s'), report('hash1', '0.20000000', '0.40000000'))
  assert.equal(next.report('t')[`${H}-list-cost-usd`], '0.05000000')
})

// BACKCOMPAT(2026-12-02): tests saved()'s shim (gateway.ts). Remove with it.
test("a file from before reports read each session and model's sum as one report of the session", () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'gateway-')), 'unreported.json')
  writeFileSync(file, JSON.stringify([['s\u0000opus', { cost: 0.1, savings: 0.2 }], ['s\u0000haiku', { cost: 0.01, savings: 0 }]]))
  const u = new Unreported(H, 'v1', 'hash1')
  u.load(file)
  const old = (model: string, cost: string, savings: string) => ({ [`${H}-version-hash`]: 'unknown', [`${H}-policy-hash`]: 'unknown', [`${H}-model`]: model, [`${H}-list-cost-usd`]: cost, [`${H}-list-savings-estimated-usd`]: savings })
  assert.deepEqual(u.report('s'), old('opus', '0.10000000', '0.20000000'))
  assert.deepEqual(u.report('s'), old('haiku', '0.01000000', '0.00000000'))
  assert.deepEqual(u.report('s'), {})
})

test('a file cut short is read as nothing, and deleted', () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'gateway-')), 'unreported.json')
  writeFileSync(file, '[["s\\u0000opus",{"cost":')
  const u = new Unreported(H, 'v1', 'hash1')
  u.load(file)
  assert.deepEqual(u.report('s'), {})
  assert.ok(!existsSync(file))
})

test('a prefix must make valid header names', () => {
  for (const p of ['x-shaver', 'X_Shaver.1']) assert.ok(validPrefix(p), p)
  for (const p of ['x shaver', 'x:shaver', 'x-shaver\n', 'é']) assert.ok(!validPrefix(p), p)
})

// The senders that send a request again after a refusal ask for each send's
// headers, so each carries a report of its own.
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

// Headers numbering each send.
const counter = () => {
  let n = 0
  return () => ({ [`${H}-n`]: String(++n) })
}

test("fetchMarked's resend without breakpoints gets headers of its own", async () => {
  const up = await refusingOnce()
  try {
    const body = JSON.stringify({ model: 'gpt-test', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'a', prompt_cache_breakpoint: {} }] }] })
    const r = await fetchMarked(up.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body }, counter())
    assert.equal(r.status, 200)
    assert.equal(up.got.length, 2)
    assert.deepEqual(up.got.map((g) => g[`${H}-n`]), ['1', '2'])
  } finally {
    up.close()
  }
})

test("fetchBound's resend without drop_block gets headers of its own", async () => {
  const up = await refusingOnce()
  try {
    const thought = { role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 's' }, { type: 'text', text: 'x' }] }
    const body = JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 10, messages: [{ role: 'user', content: 'a' }, thought, { role: 'user', content: 'b' }] })
    const r = await fetchBound(up.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body }, true, counter())
    assert.equal(r.status, 200)
    assert.equal(up.got.length, 2)
    assert.deepEqual(up.got.map((g) => g[`${H}-n`]), ['1', '2'])
  } finally {
    up.close()
  }
})
