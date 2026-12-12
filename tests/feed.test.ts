import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { spent } from '../src/cost.ts'
import { differences, FEED_URL, feed, feedWarning, mapFeed } from '../src/feed.ts'
import { fileOf, load, loaded, modelFilesInUse, modelOf, recorded, resolveIn, ROOT, use } from '../src/models.ts'

const M = 1e-6
const LITELLM = {
  sample_spec: { litellm_provider: 'openai', mode: 'chat' },
  'gpt-6.2-sol': {
    litellm_provider: 'openai', mode: 'responses',
    input_cost_per_token: 2 * M, output_cost_per_token: 10 * M, cache_read_input_token_cost: 0.1 * M, cache_creation_input_token_cost: 2.5 * M,
    input_cost_per_token_above_272k_tokens: 4 * M, output_cost_per_token_above_272k_tokens: 15 * M,
  },
  'claude-opus-9-9': {
    litellm_provider: 'anthropic', mode: 'chat',
    input_cost_per_token: 4 * M, output_cost_per_token: 20 * M, cache_read_input_token_cost: 0.4 * M, cache_creation_input_token_cost: 5 * M,
  },
  'gpt-3.5-turbo': { litellm_provider: 'openai', mode: 'chat', input_cost_per_token: 0.5 * M, output_cost_per_token: 1.5 * M },
  'text-embedding-3-large': { litellm_provider: 'openai', mode: 'embedding', input_cost_per_token: 0.13 * M },
  'openai/gpt-6.2-sol': { litellm_provider: 'openrouter', mode: 'chat', input_cost_per_token: 9 * M },
  // Google's are named with `gemini/` in LiteLLM's file.
  'gemini-9-pro': { litellm_provider: 'gemini', mode: 'chat', input_cost_per_token: 1 * M, output_cost_per_token: 2 * M, cache_read_input_token_cost: 0.1 * M },
  'gemini/gemini-4-neon': { litellm_provider: 'gemini', mode: 'chat', input_cost_per_token: 3 * M, output_cost_per_token: 15 * M, cache_read_input_token_cost: 0.15 * M },
  'gemini/gemini-2.5-pro': {
    litellm_provider: 'gemini', mode: 'chat',
    input_cost_per_token: 1.25 * M, output_cost_per_token: 10 * M, cache_read_input_token_cost: 0.125 * M,
    input_cost_per_token_above_200k_tokens: 2.5 * M, output_cost_per_token_above_200k_tokens: 15 * M,
  },
  'gemini/deep-research-preview-04-2026': { litellm_provider: 'gemini', mode: 'chat', input_cost_per_token: 2 * M, output_cost_per_token: 12 * M },
  'gemini/text-embedding-004': { litellm_provider: 'gemini', mode: 'embedding', input_cost_per_token: 0.1 * M },
  'vertex_ai/gemini-4-neon': { litellm_provider: 'vertex_ai-language-models', mode: 'chat', input_cost_per_token: 9 * M },
}

test("the feed keeps OpenAI's, Anthropic's and Google's own chat models, in dollars per million, with their write prices and long prompts", () => {
  const { models, skipped } = mapFeed(LITELLM, '2026-12-01')
  assert.deepEqual(models, {
    openai: { families: { 'gpt-sol': { models: { 'gpt-6.2-sol': { input: 2, output: 10, read: 0.1, write: 2.5, long: { over: 272_000, times: 2, output: 1.5 }, source: 'LiteLLM 2026-12-01' } } } } },
    // Anthropic's listed write price is the 5-minute rate, so it's left out.
    anthropic: { families: { 'claude-opus': { models: { 'claude-opus-9-9': { input: 4, output: 20, read: 0.4, source: 'LiteLLM 2026-12-01' } } } } },
    // Without `gemini/`, writes at the input price, long prompts past 200k.
    google: {
      families: {
        'gemini-neon': { models: { 'gemini-4-neon': { input: 3, output: 15, read: 0.15, write: 3, source: 'LiteLLM 2026-12-01' } } },
        'gemini-pro': { models: { 'gemini-2.5-pro': { input: 1.25, output: 10, read: 0.125, write: 1.25, long: { over: 200_000, times: 2, output: 1.5 }, source: 'LiteLLM 2026-12-01' } } },
      },
    },
  })
  assert.deepEqual(skipped, ['sample_spec', 'gpt-3.5-turbo', 'deep-research-preview-04-2026'])
})

test("OpenCode's name for a Gemini model finds the feed's entry", () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'shaver-feed-'))
  writeFileSync(fileOf(dir, 'stock'), readFileSync(fileOf(ROOT, 'stock')))
  writeFileSync(fileOf(dir, 'remote'), JSON.stringify(mapFeed(LITELLM, '2026-12-01').models))
  const e = resolveIn(load(dir), 'google/gemini-4-neon').entry
  assert.deepEqual([e.input, e.output, e.read, e.write], [3, 15, 0.15, 3])
})

test("a remote price that differs from stock's is named", () => {
  const stock = load(ROOT).filter((l) => l.layer === 'stock')
  const p = resolveIn(stock, 'gpt-6.2-sol').entry
  const remote = { openai: { families: { 'gpt-sol': { models: { 'gpt-6.2-sol': { input: p.input! * 2, output: p.output, read: p.read } } } } } }
  assert.deepEqual(differences(remote, stock), [`models.remote.json prices gpt-6.2-sol differently from models.stock.json: input $${p.input} → $${p.input! * 2}.`])
})

// A scratch repo with stock's file, a data folder, and a fake fetch that
// answers from `answers` in turn and records what it was asked.
function scratch(answers: (() => Response | Promise<Response>)[]) {
  const dir = mkdtempSync(path.join(tmpdir(), 'shaver-feed-'))
  writeFileSync(fileOf(dir, 'stock'), readFileSync(fileOf(ROOT, 'stock')))
  const asked: { url: string; etag?: string }[] = []
  const logged: string[] = []
  const f = feed({
    dir,
    data: path.join(dir, 'data'),
    log: (l) => logged.push(l),
    random: () => 0.5,
    fetch: (async (url: string, init: RequestInit) => {
      asked.push({ url, etag: (init.headers as Record<string, string>)['if-none-match'] })
      return answers.shift()!()
    }) as typeof fetch,
  })
  return { dir, f, asked, logged, state: () => JSON.parse(readFileSync(path.join(dir, 'data', 'price-feed', 'state.json'), 'utf8')) }
}
const ok = () => new Response(JSON.stringify(LITELLM), { status: 200, headers: { etag: '"v1"' } })
const H = 3_600_000

test('a download becomes models.remote.json and the table in use; the next check waits a day, and asks with the ETag', async () => {
  const before = modelFilesInUse()
  try {
    const s = scratch([ok, () => new Response(null, { status: 304 })])
    s.f.check(0)
    await s.f.running()
    assert.equal(s.asked[0].url, FEED_URL)
    assert.equal(s.asked[0].etag, undefined)
    assert.ok(existsSync(fileOf(s.dir, 'remote')))
    assert.equal(modelOf('claude-opus-9-9').price?.input, 4)
    assert.equal(recorded('claude-opus-9-9').modelLayers?.input, 'remote')
    // Requests within the day don't check.
    s.f.check(23 * H)
    assert.equal(s.f.running(), undefined)
    s.f.check(24 * H)
    await s.f.running()
    assert.equal(s.asked[1].etag, '"v1"')
    assert.deepEqual(s.state(), { next: 48 * H, failures: 0, etag: '"v1"' })
  } finally {
    use(before)
  }
})

test('a failing feed is tried again after 1h, 2h, 4h …, never more than a day apart; a 4xx waits a day at once', async () => {
  const down = () => {
    throw new Error('offline')
  }
  const s = scratch([down, () => new Response('', { status: 503 }), down, down, down, down, down, () => new Response('', { status: 404 })])
  let now = 0
  const waits: number[] = []
  for (let i = 0; i < 8; i++) {
    s.f.check(now)
    await s.f.running()
    const next = s.state().next
    waits.push((next - now) / H)
    now = next
  }
  assert.deepEqual(waits, [1, 2, 4, 8, 16, 24, 24, 24])
  assert.equal(s.asked.length, 8)
  assert.ok(!existsSync(fileOf(s.dir, 'remote')))
  assert.ok(s.logged.some((l) => l.includes('answered 404')))
})

test("each failure is a line in proxy.log and, from the second in a row or with no download yet, shaver info's warning; a download clears it", async () => {
  const refused = () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
  }
  const timedOut = () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  }
  const before = modelFilesInUse()
  const env = { use: process.env.NODE_USE_ENV_PROXY, https: process.env.HTTPS_PROXY }
  try {
    const s = scratch([refused, timedOut, () => new Response('', { status: 503 }), ok, refused])
    const warning = (now: number) => feedWarning(s.dir, path.join(s.dir, 'data'), now)
    // Through a proxy, the variable naming it, not its value.
    process.env.NODE_USE_ENV_PROXY = '1'
    process.env.HTTPS_PROXY = 'http://user:secret@proxy.test:3128'
    s.f.check(0)
    await s.f.running()
    delete process.env.NODE_USE_ENV_PROXY
    assert.equal(s.logged.at(-1), 'models.remote.json download failed. Error: ECONNREFUSED through HTTPS_PROXY. Next try in 1 hour.')
    // None downloaded yet, so the first failure warns.
    assert.equal(warning(30 * 60_000), 'models.remote.json download has failed past 1 try (30 minutes). Last error: ECONNREFUSED through HTTPS_PROXY.')
    s.f.check(H)
    await s.f.running()
    assert.equal(s.logged.at(-1), 'models.remote.json download failed (try 2 in a row, 1 hour). Error: timed out after 30s. Next try in 2 hours.')
    s.f.check(3 * H)
    await s.f.running()
    assert.equal(s.logged.at(-1), 'models.remote.json download failed (try 3 in a row, 3 hours). Error: answered 503. Next try in 4 hours.')
    assert.equal(warning(50 * H), 'models.remote.json download has failed past 3 tries (2 days). Last error: answered 503.')
    assert.ok(!s.logged.join('\n').includes('secret'))
    // A download ends the run: no warning, and the next failure, with a
    // download to fall back on, is the first in a row again and doesn't warn.
    s.f.check(7 * H)
    await s.f.running()
    assert.equal(warning(7 * H), undefined)
    assert.deepEqual(Object.keys(s.state()).sort(), ['etag', 'failures', 'next'])
    s.f.check(31 * H)
    await s.f.running()
    assert.equal(s.logged.at(-1), 'models.remote.json download failed. Error: ECONNREFUSED. Next try in 1 hour.')
    assert.equal(warning(31 * H), undefined)
  } finally {
    use(before)
    for (const [k, v] of [['NODE_USE_ENV_PROXY', env.use], ['HTTPS_PROXY', env.https]] as const) if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

// BACKCOMPAT(2026-12-03): tests fail()'s and feedWarning()'s shim (feed.ts). Remove with them.
test('a run of failures from before failedSince was kept shows no span', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'shaver-feed-'))
  mkdirSync(path.join(dir, 'price-feed'))
  writeFileSync(path.join(dir, 'price-feed', 'state.json'), JSON.stringify({ next: 0, failures: 2 }))
  assert.equal(feedWarning(dir, dir), 'models.remote.json download has failed past 2 tries.')
  const logged: string[] = []
  const f = feed({ dir, data: dir, log: (l) => logged.push(l), random: () => 0.5, fetch: (async () => new Response('', { status: 502 })) as typeof fetch })
  f.check(0)
  await f.running()
  assert.equal(logged.at(-1), 'models.remote.json download failed (try 3 in a row). Error: answered 502. Next try in 4 hours.')
})

test('each wait is moved by up to ±20%, so proxies that failed together spread out', async () => {
  for (const [r, hours] of [[0, 0.8], [1, 1.2]] as const) {
    const dir = mkdtempSync(path.join(tmpdir(), 'shaver-feed-'))
    const f = feed({ dir, data: dir, log: () => {}, random: () => r, fetch: (async () => new Response('', { status: 502 })) as typeof fetch })
    f.check(0)
    await f.running()
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'price-feed', 'state.json'), 'utf8')).next, hours * H)
  }
})

test('a download with no usable prices leaves the remote layer as it was, and waits a day', async () => {
  const before = modelFilesInUse()
  try {
    const s = scratch([ok, () => new Response('not json', { status: 200 })])
    s.f.check(0)
    await s.f.running()
    const remote = readFileSync(fileOf(s.dir, 'remote'), 'utf8')
    s.f.check(24 * H)
    await s.f.running()
    assert.equal(readFileSync(fileOf(s.dir, 'remote'), 'utf8'), remote)
    assert.equal(s.state().next, 48 * H)
    assert.ok(s.logged.some((l) => l.includes('no usable prices')))
  } finally {
    use(before)
  }
})

test('the state survives a restart, so a new proxy waits out the day too', async () => {
  const s = scratch([ok])
  const before = modelFilesInUse()
  try {
    s.f.check(0)
    await s.f.running()
  } finally {
    use(before)
  }
  const again = feed({ dir: s.dir, data: path.join(s.dir, 'data'), log: () => {}, fetch: (() => assert.fail('checked again within the day')) as unknown as typeof fetch })
  again.check(H)
  assert.equal(again.running(), undefined)
})

test("a remote file left out at startup is downloaded again in full, once, and then waits the day", async () => {
  const s = scratch([ok])
  const before = modelFilesInUse()
  const asked: (string | undefined)[] = []
  const answers = [ok, () => assert.fail('checked again within the day')]
  const f = () => feed({ dir: s.dir, data: path.join(s.dir, 'data'), log: () => {}, fetch: (async (_: string, init: RequestInit) => (asked.push((init.headers as Record<string, string>)['if-none-match']), answers.shift()!())) as typeof fetch })
  try {
    s.f.check(0)
    await s.f.running()
    // A newer shaver's remote file, which this one can't read.
    writeFileSync(fileOf(s.dir, 'remote'), JSON.stringify({ openai: { families: { 'gpt-sol': { models: { 'gpt-6.1-sol': { future_price: 1 } } } } } }))
    assert.deepEqual(loaded(s.dir).unread.map((u) => u.file), ['models.remote.json'])
    const again = f()
    again.check(H)
    await again.running()
    assert.deepEqual(asked, [undefined])
    assert.deepEqual(loaded(s.dir).unread, [])
    again.check(2 * H)
    assert.equal(again.running(), undefined)
    // A restart with the file read keeps the saved day.
    const third = f()
    third.check(3 * H)
    assert.equal(third.running(), undefined)
  } finally {
    use(before)
  }
})

test("a download this shaver can't read either is tried once, not at every start", async () => {
  const s = scratch([])
  const before = modelFilesInUse()
  let asked = 0
  const f = () => feed({ dir: s.dir, data: path.join(s.dir, 'data'), log: () => {}, fetch: (async () => (asked++, new Response('{ not json', { status: 200 }))) as typeof fetch })
  // Not due for 10 hours, as after an earlier download.
  mkdirSync(path.join(s.dir, 'data', 'price-feed'), { recursive: true })
  writeFileSync(path.join(s.dir, 'data', 'price-feed', 'state.json'), JSON.stringify({ next: 10 * H, failures: 0, etag: '"v1"' }))
  try {
    writeFileSync(fileOf(s.dir, 'remote'), '{ newer')
    const first = f()
    assert.equal(existsSync(fileOf(s.dir, 'remote')), false)
    assert.deepEqual(loaded(s.dir).unread, [])
    first.check(0)
    await first.running()
    assert.equal(asked, 1)
    // The next start has nothing to replace, so it keeps the backoff.
    const second = f()
    second.check(0)
    assert.equal(second.running(), undefined)
    assert.equal(asked, 1)
  } finally {
    use(before)
  }
})

test("a request is priced on its recorded entry, not on the files now in use", () => {
  const u = { input_tokens: 1_000_000, output_tokens: 0 }
  const now = spent('gpt-6.2-sol', undefined, u)
  assert.equal(spent('gpt-6.2-sol', undefined, u, { input: 7, output: 1, read: 0.1 }), 7)
  assert.notEqual(now, 7)
})
