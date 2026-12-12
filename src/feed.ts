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

const FILE = 'models.remote.json'

// When to check next, and what the last download was. `failures` counts the
// checks failed in a row, the first of them at `failedSince`, the last with
// `error`.
type State = { next: number; failures: number; etag?: string; failedSince?: number; error?: string }

// A wait or a span, in minutes under an hour, hours under a day, else days.
export function duration(ms: number): string {
  const [n, unit] = ms < HOUR ? [Math.max(1, Math.round(ms / 60_000)), 'minute'] : ms < DAY ? [Math.round(ms / HOUR), 'hour'] : [Math.round(ms / DAY), 'day']
  return `${n} ${unit}${n === 1 ? '' : 's'}`
}

// A failed fetch's reason: a timeout, Node's error code (ECONNREFUSED,
// ENOTFOUND), or the message; and the variable naming the proxy it went
// through, never its value, which may hold a password (node-wrapper sets
// NODE_USE_ENV_PROXY).
function errorOf(err: unknown): string {
  const e = err as Error & { cause?: { code?: string; message?: string } }
  const why = e?.name === 'TimeoutError' ? `timed out after ${TIMEOUT_MS / 1000}s` : (e?.cause?.code ?? e?.cause?.message ?? e?.message ?? String(err))
  const via = process.env.NODE_USE_ENV_PROXY === '1' ? ['HTTPS_PROXY', 'https_proxy'].find((v) => process.env[v]) : undefined
  return via ? `${why} through ${via}` : why
}

// `shaver info`'s warning when the remote file has failed to download twice
// in a row, or once with none downloaded yet.
export function feedWarning(dir: string, data: string, now = Date.now()): string | undefined {
  let state: State
  try {
    state = JSON.parse(readFileSync(path.join(data, 'price-feed', 'state.json'), 'utf8'))
  } catch {
    return undefined
  }
  const n = state.failures ?? 0
  if (!n || (n < 2 && existsSync(fileOf(dir, 'remote')))) return undefined
  // BACKCOMPAT(2026-12-03)
  //   Before: the state file kept no failedSince or error.
  //   Shim: a state without them shows the count alone.
  //   Remove when: with fail()'s, in feed().
  const since = state.failedSince !== undefined ? ` (${duration(now - state.failedSince)})` : ''
  return `${FILE} download has failed past ${n} ${n === 1 ? 'try' : 'tries'}${since}.${state.error ? ` Last error: ${state.error}.` : ''}`
}

// LiteLLM's providers whose own chat models the feed keeps, the prefix their
// names carry there, and the creator they're filed under.
const CREATORS: Record<string, { prefix: string; creator: string }> = {
  openai: { prefix: '', creator: 'openai' },
  anthropic: { prefix: '', creator: 'anthropic' },
  gemini: { prefix: 'gemini/', creator: 'google' },
}

// Prices from LiteLLM's file, for OpenAI's, Anthropic's and Google's own chat
// models, in dollars per million tokens, Google's without their `gemini/`. An
// entry needs input, output and cache-read prices; one without them, or with
// a price that isn't a number of 0 or more, is left out and named in
// `skipped`. Anthropic's listed write price is the 5-minute rate, which would
// hide the 1-hour rate's 2×, so only OpenAI's write price is kept. Google's
// caching charges nothing extra to write, and LiteLLM lists no write price,
// so its writes are at the input price. A long prompt's prices are read from
// the threshold in their names (272k for OpenAI's, 200k for Google's).
export function mapFeed(raw: unknown, date: string): { models: ModelFile; skipped: string[] } {
  const models: ModelFile = {}
  const skipped: string[] = []
  if (typeof raw !== 'object' || raw === null) return { models, skipped }
  const M = 1e6
  const price = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v * M * 1e6) / 1e6 : undefined)
  for (const [full, m] of Object.entries(raw as Record<string, Record<string, unknown>>)) {
    const c = CREATORS[m?.litellm_provider as string]
    if (!c || !full.startsWith(c.prefix) || !['chat', 'responses'].includes(m.mode as string)) continue
    const name = full.slice(c.prefix.length)
    if (/[/:]/.test(name)) continue
    const creator = c.creator
    const e: Entry = { input: price(m.input_cost_per_token), output: price(m.output_cost_per_token), read: price(m.cache_read_input_token_cost) }
    if (e.input === undefined || e.output === undefined || e.read === undefined) {
      skipped.push(name)
      continue
    }
    const write = creator === 'openai' ? price(m.cache_creation_input_token_cost) : creator === 'google' ? e.input : undefined
    if (write !== undefined) e.write = write
    const over = Object.keys(m).map((k) => /^input_cost_per_token_above_(\d+)k_tokens$/.exec(k)?.[1]).find((k) => k !== undefined)
    const longIn = price(m[`input_cost_per_token_above_${over}k_tokens`])
    const longOut = price(m[`output_cost_per_token_above_${over}k_tokens`])
    if (over && longIn !== undefined && e.input > 0) {
      e.long = { over: Number(over) * 1000, times: Math.round((longIn / e.input) * 1e4) / 1e4 }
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
        if (changed.length) lines.push(`${FILE} prices ${name} differently from models.stock.json: ${changed.map((k) => `${k} $${s.entry[k]} → $${r[k]}`).join(', ')}.`)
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
    o.log(`${FILE} can't be read by this shaver, so it was deleted, to download again.`)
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
    if (skipped.length) o.log(`${FILE} leaves out ${skipped.length} models without input, output and cache-read prices.`)
    for (const line of differences(models, l.table.filter((x) => x.layer === 'stock'))) o.log(line)
    return true
  }

  // A failed check, a line in proxy.log: the try it was in a row, its error,
  // and the wait before the next.
  const fail = (now: number, error: string, wait: number) => {
    const failures = (state.failures ?? 0) + 1
    // BACKCOMPAT(2026-12-03)
    //   Before: the state file kept no failedSince.
    //   Shim: a run of failures from before then has no span, here or in
    //   shaver info (feedWarning).
    //   Remove when: upgrading from before 2026-12-03 is no longer supported. A
    //   run of failures ends at the next download, at most a day apart.
    const failedSince = failures > 1 ? state.failedSince : now
    state = { ...state, next: later(now, wait), failures, ...(failedSince !== undefined && { failedSince }), error }
    save()
    const span = failedSince !== undefined ? `, ${duration(now - failedSince)}` : ''
    const streak = failures > 1 ? ` (try ${failures} in a row${span})` : ''
    o.log(`${FILE} download failed${streak}. Error: ${error}. Next try in ${duration(state.next - now)}.`)
  }

  const run = async (now: number) => {
    // Anything that may pass (no network, a timeout, a 5xx) is tried again
    // after a wait that doubles from an hour up to a day; a 4xx means the file
    // moved or access was refused, and a download with no usable prices won't
    // change within the hour, so each waits a day.
    let error: string
    let wait = Math.min(DAY, HOUR * 2 ** (state.failures ?? 0))
    try {
      const fresh = state.etag && existsSync(rawFile) && existsSync(fileOf(o.dir, 'remote'))
      const res = await get(FEED_URL, { headers: fresh ? { 'if-none-match': state.etag! } : {}, signal: AbortSignal.timeout(TIMEOUT_MS) })
      if (res.status === 200 || res.status === 304) {
        if (res.status === 200) {
          const text = await res.text()
          if (!apply(text, now)) return fail(now, 'no usable prices', DAY)
          mkdirSync(folder, { recursive: true })
          writeFileSync(rawFile, text)
          state.etag = res.headers.get('etag') ?? undefined
        }
        state = { next: later(now, DAY), failures: 0, ...(state.etag && { etag: state.etag }) }
        return save()
      }
      error = `answered ${res.status}`
      if (res.status >= 400 && res.status < 500) wait = DAY
    } catch (err) {
      error = errorOf(err)
    }
    fail(now, error, wait)
  }

  return {
    // Starts a check in the background when one is due.
    check(now = Date.now()) {
      if (inFlight || now < state.next) return
      inFlight = run(now)
        .catch((err) => o.log(`${FILE} download failed. Error: ${(err as Error).message}.`))
        .finally(() => (inFlight = undefined))
    },
    running: () => inFlight,
  }
}
