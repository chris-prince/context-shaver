import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { complete, entryOf, familyOf, fileOf, load, modelFrom, modelKeys, modelOf, parse, resolveIn, ROOT, tableInUse, type ModelFile } from '../src/models.ts'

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

test('a free model is priced at 0', () => {
  const m = modelFrom(resolveIn(load(dir({ local: sol({ input: 0, output: 0, read: 0 }) })), 'gpt-6.1-sol').entry)
  assert.deepEqual([m.price?.input, m.price?.output, m.price?.read], [0, 0, 0])
})

test('a bad local or org file stops the load, naming the file and model', () => {
  const bad: [Partial<Record<'local' | 'org', ModelFile | string>>, RegExp][] = [
    [{ local: '{ "openai": ' }, /models\.local\.json: not JSON/],
    [{ org: sol({ input: -1 }) }, /models\.org\.json: gpt-6\.1-sol: input is -1/],
    [{ local: sol({ inptu: 2 }) }, /gpt-6\.1-sol: inptu is not a field/],
    [{ local: sol({ compaction: { at: 'soon' } }) }, /compaction\.at is "soon"/],
    [{ local: { openai: { families: { 'gpt-sol': { models: { 'gpt-6-luna': { ttl: 1 } } } } } } }, /gpt-6-luna is filed under family gpt-sol/],
    [{ local: { acme: { families: { 'acme-fast': { models: { 'acme-fast-1': { input: 1, output: 2 } } } } } } }, /acme-fast-1: a price needs input, output and read; it has only input, output/],
    [{ local: { acme: { families: { 'acme-fast': { models: { 'acme-fast-1': { compaction: { at: 9 } } } } } } } }, /compaction needs at, kept, summary and ms/],
  ]
  for (const [files, msg] of bad) assert.throws(() => load(dir(files)), msg)
})

test("whole-line comments are allowed in a model file", () => {
  assert.deepEqual(parse('// note\n{\n  // more\n  "openai": {}\n}\n', 'f'), { openai: {} })
})
