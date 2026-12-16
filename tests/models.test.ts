import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { complete, entryOf, familyOf, fileOf, load, loaded, modelFrom, modelKeys, modelOf, parse, resolveIn, ROOT, tableInUse, type ModelFile } from '../src/models.ts'
import { unreadWarning } from '../src/unread.ts'
import { spent, type Usage } from '../src/cost.ts'
import { rates, writeCost } from '../src/trim.ts'

const stock = load(ROOT)

test("under the test runner the repo's folder gives the stock file alone, in use too, whatever this machine has", () => {
  assert.deepEqual(stock.map((l) => l.layer), ['stock'])
  assert.deepEqual(tableInUse().map((l) => l.layer), ['stock'])
})

test('every stock key is its own entry, and none is the end of another', () => {
  const norm = (s: string) => s.toLowerCase().replace(/[/._]/g, '-')
  const keys = modelKeys(stock)
  for (const k of keys) {
    assert.equal(resolveIn(stock, k).key, k)
    for (const o of keys) if (o !== k) assert.ok(!norm(k).endsWith('-' + norm(o)) && norm(k) !== norm(o), `${k} ends with ${o}`)
  }
})

test('every stock model resolves whole', () => {
  for (const k of modelKeys(stock)) complete(resolveIn(stock, k), k)
})

test("a router's or gateway's name finds its model by its end", () => {
  const cases: [string, string | undefined][] = [
    ['openai/gpt-6-luna', 'gpt-6-luna'],
    ['openai-gpt-6-luna', 'gpt-6-luna'],
    ['OpenAI/GPT-6-Luna', 'gpt-6-luna'],
    ['bedrock/claude-opus-4-6', 'claude-opus-4-6'],
    ['aws-claude-sonnet-4-6-1m', 'claude-sonnet-4-6'],
    ['claude-opus-4.6-1m', 'claude-opus-4-6'],
    ['anthropic/claude-opus-5.5', 'claude-opus-5-5'],
    ['global.openai.gpt-6.1-sol', 'gpt-6.1-sol'],
    ['openai/gpt-5.6-terra', 'gpt-5.6-terra'],
    // The longest key wins, and a match starts at a separator.
    ['gpt-6.2-sol', 'gpt-6.2-sol'],
    ['claude-opus-4-5', undefined],
    ['chatgpt-6-sol', undefined],
    ['constructor', undefined],
    ['openai/gpt-5.6', undefined],
  ]
  for (const [name, key] of cases) assert.equal(entryOf(name), key, name)
  assert.deepEqual(modelOf('openai/gpt-6.1-sol'), modelOf('gpt-6.1-sol'))
  assert.equal(modelOf('chatgpt-6-sol').price, undefined)
})

test("gpt-5.6-terra is OpenAI's price, compacting at 90% of its 272K window", () => {
  const m = modelOf('gpt-5.6-terra')
  assert.deepEqual([m.price?.input, m.price?.output, m.price?.read, m.price?.write], [2, 12, 0.2, 2.5])
  assert.equal(m.compaction?.at, 244_800)
})

test("a name's family drops its version numbers, and an unlisted version gets its family's settings, not a price", () => {
  assert.equal(familyOf('gpt-6.2-sol'), 'gpt-sol')
  assert.equal(familyOf('claude-opus-5-5'), 'claude-opus')
  assert.equal(familyOf('claude-haiku-4-5-20251001'), 'claude-haiku')
  assert.equal(familyOf('claude-opus-4.6-1m'), 'claude-opus')
  const m = modelOf('gpt-6.3-sol')
  assert.equal(m.price, undefined)
  assert.deepEqual([m.ttl, m.lookbackCounts, m.compaction?.at], [1800, 'items', 244_800])
  assert.equal(modelOf('gpt-7-terra').compaction?.at, 450_000)
})

// A folder holding the stock file and the given layers.
function dir(files: Partial<Record<'local' | 'org' | 'remote', ModelFile | string>>): string {
  const d = mkdtempSync(path.join(tmpdir(), 'models-'))
  copyFileSync(fileOf(ROOT, 'stock'), fileOf(d, 'stock'))
  for (const [layer, f] of Object.entries(files)) writeFileSync(fileOf(d, layer as 'local'), typeof f === 'string' ? f : JSON.stringify(f))
  return d
}
const sol = (e: object) => ({ openai: { families: { 'gpt-sol': { models: { 'gpt-6.1-sol': e } } } } })

test('layers override one another local, org, remote, stock, field by field, nested fields too', () => {
  const t = load(dir({ remote: sol({ input: 3, output: 11, read: 0.3 }), org: sol({ output: 12, compaction: { at: 100_000 } }), local: sol({ read: 0.5 }) }))
  const r = resolveIn(t, 'gpt-6.1-sol')
  const m = modelFrom(r.entry)
  assert.deepEqual([m.price?.input, m.price?.output, m.price?.read, m.price?.write], [3, 12, 0.5, 2.5])
  assert.deepEqual(m.compaction, { at: 100_000, kept: 'prompts', summary: 3500, summarized: 800, cold: true, ms: 50_000 })
  assert.equal(m.ttl, 1800)
  assert.deepEqual(r.from, { input: 'remote', output: 'org', compaction: 'org', read: 'local' })
})

test("each layer resolves a model on its own first, so a local family value beats an org model value", () => {
  const t = load(dir({ org: sol({ ttl: 600 }), local: { openai: { families: { 'gpt-sol': { ttl: 900 } } } } }))
  assert.equal(modelFrom(resolveIn(t, 'gpt-6.1-sol').entry).ttl, 900)
})

test('a model only a higher layer has gets its creator and family from stock', () => {
  const t = load(dir({ remote: { openai: { families: { 'gpt-sol': { models: { 'gpt-6.3-sol': { input: 1, output: 2, read: 0.1 } } } } } } }))
  const m = modelFrom(resolveIn(t, 'openai/gpt-6.3-sol').entry)
  assert.deepEqual([m.price?.input, m.ttl, m.compaction?.at], [1, 1800, 244_800])
  assert.equal(resolveIn(t, 'gpt-6.3-sol').key, 'gpt-6.3-sol')
})

test('a remote-only alias writes at its family’s rate, and cost.ts and trim.ts price its writes alike', () => {
  // As the feed writes them: LiteLLM lists no write price for either.
  const remote = { openai: { families: { gpt: { models: { 'gpt-5.4-2026-03-05': { input: 2.5, output: 15, read: 0.25 } } }, 'gpt-sol': { models: { 'gpt-6.2-sol-2026-11-20': { input: 2, output: 10, read: 0.1 } } } } } }
  const t = load(dir({ remote }))
  const entry = (name: string) => resolveIn(t, name).entry
  // 100K tokens written (under the 272K long-prompt price), unsplit: OpenAI's
  // usage gives no TTL, so cost.ts took them for an hour's at 2x input.
  const written: Usage = { input_tokens: 0, cache_creation_input_tokens: 100_000, output_tokens: 0 }
  const perM = (name: string) => (spent(name, undefined, written, entry(name)) / 100_000) * 1e6
  // A dated sol writes at gpt-6.2-sol's 1.25x, its family's.
  assert.equal(modelFrom(entry('gpt-6.2-sol-2026-11-20')).price?.write, 2.5)
  assert.equal(modelFrom(entry('gpt-6.2-sol-2026-11-20')).price?.write, modelFrom(entry('gpt-6.2-sol')).price?.write)
  assert.ok(Math.abs(perM('gpt-6.2-sol-2026-11-20') - perM('gpt-6.2-sol')) < 1e-9)
  // A model from before GPT-5.6 writes at the input price, OpenAI's.
  assert.equal(modelFrom(entry('gpt-5.4-2026-03-05')).price?.write, 2.5)
  assert.ok(Math.abs(perM('gpt-5.4-2026-03-05') - 2.5) < 1e-9)
  // trim.ts counts a write at the price cost.ts does, with automatic caching or not.
  for (const name of ['gpt-6.2-sol-2026-11-20', 'gpt-5.4-2026-03-05'])
    for (const auto of [true, false]) {
      const m = modelFrom(entry(name))
      assert.ok(Math.abs(rates(m, auto).write * m.price!.input - perM(name)) < 1e-9, `${name} ${auto}`)
    }
})

test('gpt-5.4 and gpt-5.5 write at the input price, with the feed or without it', () => {
  // OpenAI's pricing page lists no write price for either, and its
  // prompt-caching guide charges 1.25x for a write only from GPT-5.6 on.
  // The feed lists them, as LiteLLM does, with no write price.
  const remote = { openai: { families: { gpt: { models: { 'gpt-5.4': { input: 2.5, output: 15, read: 0.25 }, 'gpt-5.5': { input: 5, output: 30, read: 0.5 } } } } } }
  const written: Usage = { input_tokens: 0, cache_creation_input_tokens: 100_000, output_tokens: 0 }
  for (const t of [stock, load(dir({ remote }))])
    for (const [name, input] of [['gpt-5.4', 2.5], ['gpt-5.5', 5]] as const) {
      const m = modelFrom(resolveIn(t, name).entry)
      assert.equal(m.price?.write, input, name)
      assert.ok(Math.abs((spent(name, undefined, written, resolveIn(t, name).entry) / 100_000) * 1e6 - input) < 1e-9, name)
      assert.equal(rates(m, true).write, 1, name)
    }
})

test("a provider's writeTimes prices its writes: DeepInfra's DeepSeek writes at the input price", () => {
  const m = modelOf('deepseek/deepseek-v4.1-flash', 'deepinfra')
  assert.equal(m.price?.write, 0.14)
  const written: Usage = { input_tokens: 0, cache_creation_input_tokens: 1e6, output_tokens: 0 }
  assert.ok(Math.abs(spent('deepseek/deepseek-v4.1-flash', 'deepinfra', written) - 0.14) < 1e-9)
  assert.ok(Math.abs(writeCost(m, true) - (1 / 0.03 - 1)) < 1e-9)
})

test("Anthropic's writes are unchanged: 1.25x input for 5 minutes, 2x for the hour", () => {
  const m = modelOf('claude-opus-5-5')
  assert.equal(m.price?.write, undefined)
  const u = (m5: number, h1: number): Usage => ({ input_tokens: 0, cache_creation_input_tokens: m5 + h1, cache_creation: { ephemeral_5m_input_tokens: m5, ephemeral_1h_input_tokens: h1 }, output_tokens: 0 })
  assert.equal(spent('claude-opus-5-5', undefined, u(1e6, 0)), 5)
  assert.equal(spent('claude-opus-5-5', undefined, u(0, 1e6)), 8)
  assert.equal(writeCost(modelOf('claude-opus-5-5')), 39)
  assert.ok(Math.abs(writeCost({ ...m, ttl: 300 }) - 24) < 1e-9)
})

test('a free model is priced at 0', () => {
  const m = modelFrom(resolveIn(load(dir({ local: sol({ input: 0, output: 0, read: 0 }) })), 'gpt-6.1-sol').entry)
  assert.deepEqual([m.price?.input, m.price?.output, m.price?.read], [0, 0, 0])
})

test("a model file above stock that can't be read is left out, named with why, and the others run", () => {
  const bad: [Partial<Record<'local' | 'org' | 'remote', ModelFile | string>>, string, RegExp][] = [
    [{ local: '{ "openai": ' }, 'models.local.json', /^not JSON/],
    [{ org: sol({ input: -1 }) }, 'models.org.json', /^gpt-6\.1-sol: input is -1/],
    [{ remote: sol({ inptu: 2 }) }, 'models.remote.json', /gpt-6\.1-sol: inptu is not a field/],
    [{ local: sol({ compaction: { at: 'soon' } }) }, 'models.local.json', /compaction\.at is "soon"/],
    [{ local: { openai: { families: { 'gpt-sol': { models: { 'gpt-6-luna': { ttl: 1 } } } } } } }, 'models.local.json', /gpt-6-luna is filed under family gpt-sol/],
    [{ local: { acme: { families: { 'acme-fast': { models: { 'acme-fast-1': { input: 1, output: 2 } } } } } } }, 'models.local.json', /^acme-fast-1: a price needs input, output and read; it has only input, output/],
    [{ local: { acme: { families: { 'acme-fast': { models: { 'acme-fast-1': { compaction: { at: 9 } } } } } } } }, 'models.local.json', /compaction needs at, kept, summary and ms/],
  ]
  for (const [files, file, reason] of bad) {
    const got = loaded(dir(files))
    assert.deepEqual([got.used, got.unread.map((u) => u.file)], [['models.stock.json'], [file]])
    assert.match(got.unread[0].reason, reason)
  }
  // Several left out, in the order they're layered, and one that reads still used.
  const d = dir({ remote: '{', org: sol({ output: 12 }), local: sol({ input: -1 }) })
  const got = loaded(d)
  assert.deepEqual([got.used, got.unread.map((u) => u.file)], [['models.org.json', 'models.stock.json'], ['models.remote.json', 'models.local.json']])
  assert.equal(resolveIn(got.table, 'gpt-6.1-sol').entry.output, 12)
  assert.match(unreadWarning(d, got)!, /^Cannot read models\.remote\.json \(not JSON: .*\) or models\.local\.json \(gpt-6\.1-sol: input is -1\), so running on models\.org\.json and models\.stock\.json alone\. Fix the errors, then restart shaver\.$/)
  // A bad stock file still stops the load: it comes with the code.
  const s = dir({})
  writeFileSync(fileOf(s, 'stock'), '{')
  assert.throws(() => loaded(s), /models\.stock\.json: not JSON/)
})

test("whole-line comments are allowed in a model file", () => {
  assert.deepEqual(parse('// note\n{\n  // more\n  "openai": {}\n}\n', 'f'), { openai: {} })
})
