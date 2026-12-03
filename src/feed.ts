// The remote layer of model prices: LiteLLM's price file, checked at most
// once a day while the proxy has requests, mapped to our format and written
// to models.remote.json, which outranks only models.stock.json.
//
// The download and its ETag stay in proxy-data/price-feed/; nobody edits
// them. A check never holds up a request: it runs in the background, and the
// table in use is swapped when a new file is written.
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { familyOf, fileOf, loaded, parse, resolveIn, use, type Entry, type ModelFile, type Table } from './models.ts'

export const FEED_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'
const HOUR = 3_600_000
const DAY = 24 * HOUR
const TIMEOUT_MS = 30_000

// When to check next, and what the last download was.
type State = { next: number; failures: number; etag?: string }

// Prices from LiteLLM's file, for OpenAI's and Anthropic's own chat models,
// in dollars per million tokens. An entry needs input, output and cache-read
// prices; one without them, or with a price that isn't a number of 0 or
// more, is left out and named in `skipped`. Anthropic's listed write price
// is the 5-minute rate, which would hide the 1-hour rate's 2×, so only
// OpenAI's write price is kept.
export function mapFeed(raw: unknown, date: string): { models: ModelFile; skipped: string[] } {
  const models: ModelFile = {}
  const skipped: string[] = []
  if (typeof raw !== 'object' || raw === null) return { models, skipped }
  const M = 1e6
  const price = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v * M * 1e6) / 1e6 : undefined)
  for (const [name, m] of Object.entries(raw as Record<string, Record<string, unknown>>)) {
    const creator = m?.litellm_provider
    if ((creator !== 'openai' && creator !== 'anthropic') || !['chat', 'responses'].includes(m.mode as string) || /[/:]/.test(name)) continue
    const e: Entry = { input: price(m.input_cost_per_token), output: price(m.output_cost_per_token), read: price(m.cache_read_input_token_cost) }
    if (e.input === undefined || e.output === undefined || e.read === undefined) {
      skipped.push(name)
      continue
    }
    const write = creator === 'openai' ? price(m.cache_creation_input_token_cost) : undefined
    if (write !== undefined) e.write = write
    const longIn = price(m.input_cost_per_token_above_272k_tokens)
    const longOut = price(m.output_cost_per_token_above_272k_tokens)
    if (longIn !== undefined && e.input > 0) {
      e.long = { over: 272_000, times: Math.round((longIn / e.input) * 1e4) / 1e4 }
      if (longOut !== undefined && e.output > 0) e.long.output = Math.round((longOut / e.output) * 1e4) / 1e4
    }
    e.source = `LiteLLM ${date}`
    const fam = familyOf(name)
    const families = (models[creator] ??= { families: {} }).families!
    ;((families[fam] ??= { models: {} }).models ??= {})[name] = e
  }
  return { models, skipped }
}

// Each remote price that differs from stock's, as a line for proxy.log.
export function differences(remote: ModelFile, stock: Table): string[] {
  const lines: string[] = []
  for (const c of Object.values(remote))
    for (const fam of Object.values(c.families ?? {}))
      for (const [name, r] of Object.entries(fam.models ?? {})) {
        const s = resolveIn(stock, name)
        if (!s.key || s.entry.input === undefined) continue
        const changed = (['input', 'output', 'read', 'write'] as const).filter((k) => r[k] !== undefined && s.entry[k] !== undefined && r[k] !== s.entry[k])
        if (changed.length) lines.push(`${name}: ${changed.map((k) => `${k} $${s.entry[k]} → $${r[k]}`).join(', ')}`)
      }
  return lines
}

export type Feed = { check: (now?: number) => void; running: () => Promise<void> | undefined }

// `dir` is where the model files are, `data` the proxy's data folder.
export function feed(o: { dir: string; data: string; log: (line: string) => void; fetch?: typeof fetch; random?: () => number }): Feed {
  const folder = path.join(o.data, 'price-feed')
  const stateFile = path.join(folder, 'state.json')
  const rawFile = path.join(folder, 'litellm.json')
  const get = o.fetch ?? fetch
  const random = o.random ?? Math.random
  let state: State = { next: 0, failures: 0 }
  try {
    state = JSON.parse(readFileSync(stateFile, 'utf8'))
  } catch {}
  // A remote file that's left out (models.ts, loaded), such as one a newer
  // shaver wrote, is deleted and downloaded again in full on the first check.
  // Deleted, so a download this shaver can't read either is tried once, not
  // at every start.
  const remoteFile = fileOf(o.dir, 'remote')
  if (loaded(o.dir).unread.some((u) => u.file === path.basename(remoteFile))) {
    unlinkSync(remoteFile)
    use(loaded(o.dir))
    o.log(`price feed: deleted ${path.basename(remoteFile)}, which this shaver can't read, to download it again`)
    state = { next: 0, failures: 0 }
  }
  let inFlight: Promise<void> | undefined
  const save = () => {
    mkdirSync(folder, { recursive: true })
    writeFileSync(stateFile + '.tmp', JSON.stringify(state) + '\n')
    renameSync(stateFile + '.tmp', stateFile)
  }
  // Each wait is moved by up to ±20%, so proxies that failed together don't
  // try again together.
  const later = (now: number, ms: number) => now + Math.round(ms * (0.8 + 0.4 * random()))

  // Maps a download and makes it the remote layer.
  const apply = (text: string, now: number): boolean => {
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      return false
    }
    const { models, skipped } = mapFeed(raw, new Date(now).toISOString().slice(0, 10))
    if (!Object.keys(models).length) return false
    const remote = fileOf(o.dir, 'remote')
    const body = JSON.stringify(models, null, 2) + '\n'
    parse(body, remote)
    writeFileSync(remote + '.tmp', body)
    renameSync(remote + '.tmp', remote)
    const l = loaded(o.dir)
    use(l)
    if (skipped.length) o.log(`price feed: left out ${skipped.length} models without input, output and cache-read prices`)
    for (const line of differences(models, l.table.filter((x) => x.layer === 'stock'))) o.log(`price feed: ${line}`)
    return true
  }

  const run = async (now: number) => {
    let status: number | undefined
    let text: string | undefined
    try {
      const fresh = state.etag && existsSync(rawFile) && existsSync(fileOf(o.dir, 'remote'))
      const res = await get(FEED_URL, { headers: fresh ? { 'if-none-match': state.etag! } : {}, signal: AbortSignal.timeout(TIMEOUT_MS) })
      status = res.status
      if (res.status === 200) text = await res.text()
      if (res.status === 200 || res.status === 304) {
        if (text !== undefined) {
          if (!apply(text, now)) {
            o.log('price feed: the download had no usable prices; next check in a day')
            state = { ...state, next: later(now, DAY), failures: 0 }
            return save()
          }
          mkdirSync(folder, { recursive: true })
          writeFileSync(rawFile, text)
          state.etag = res.headers.get('etag') ?? undefined
        }
        state = { ...state, next: later(now, DAY), failures: 0 }
        return save()
      }
    } catch (err) {
      if (status === 200) o.log(`price feed: ${(err as Error).message}`)
    }
    // A 4xx means the file moved or access was refused, which waiting an
    // hour won't fix; anything else (no network, a timeout, a 5xx) may pass,
    // so the wait doubles from an hour up to a day.
    if (status !== undefined && status >= 400 && status < 500) {
      o.log(`price feed: ${FEED_URL} answered ${status}; next check in a day`)
      state = { ...state, next: later(now, DAY), failures: state.failures + 1 }
    } else {
      state = { ...state, next: later(now, Math.min(DAY, HOUR * 2 ** state.failures)), failures: state.failures + 1 }
    }
    save()
  }

  return {
    // Starts a check in the background when one is due.
    check(now = Date.now()) {
      if (inFlight || now < state.next) return
      inFlight = run(now)
        .catch((err) => o.log(`price feed: ${(err as Error).message}`))
        .finally(() => (inFlight = undefined))
    },
    running: () => inFlight,
  }
}
