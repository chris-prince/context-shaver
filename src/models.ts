// What the proxy knows of each model: its prices and how its prompt cache
// behaves, read from the model files in the repo's root (models.stock.json
// describes their fields, and holds what was measured). Layers override one
// another in LAYERS' order; within each, a model's own values override its
// family's, which override its creator's. Under `providers`, what one provider
// behind a router does differently, which overrides the rest field by field.
// The provider is the one a request pins (Canonical.provider), as OpenCode
// pins OpenRouter's with provider.order.

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { Unread } from './unread.ts'

// Dollars a million tokens (models.stock.json, input, output, read, write and long).
export type Price = { input: number; output: number; read: number; write?: number; long?: { over: number; times: number; output?: number } }

// A written token's dollars a million: the model's write price (its own, or
// its writeTimes, modelFrom), else Anthropic's 1.25x input for an entry that
// lasts 5 minutes (`short`) and 2x for one that lasts the hour. cost.ts,
// trim.ts and scripts/check-prices.ts all price writes by it.
export const writePrice = (p: Pick<Price, 'input' | 'write'>, short: boolean) => p.write ?? p.input * (short ? 1.25 : 2)

export type Model = {
  price?: Price
  lookback: number
  lookbackCounts?: 'items'
  ttl?: number
  summaryThreshold?: number
  compaction?: Compaction
  // The later requests a trim's savings are counted over (trim.ts, decide),
  // given the requests before this one and those since the messages were
  // last trimmed.
  horizon: (n: number, since: number) => number
}
export type Compaction = { at: number; kept: number | 'prompts'; summary: number; summarized?: number; cold?: true; ms: number }

// Codex keeps the newest user messages up to 64K tokens (compact_remote_v2.rs,
// RETAINED_MESSAGE_TOKEN_BUDGET, by osolmaz's reading of its source; local/notes.md).
export const PROMPTS_KEPT = 64_000

// The horizon is one for every harness. A trim held back now is mostly made a
// little later, once as much more is due, so its savings are counted only
// over half the requests since the last trim. In backtests of Claude Code,
// Codex and OpenCode sessions (2026-11-17, local/notes.md, "A trim's
// horizon") that did as well as or better than each harness's best before
// (min(20, 0.6n) for Claude Code, 5 for Codex and OpenCode). SINCE = Infinity
// gives the horizon without the cap.
export const SINCE = 0.5
const DEFAULT: Model = { lookback: 20, horizon: (n, since) => Math.min(20, 0.6 * n, SINCE * since) }

// A model file's entry, at any level, as written.
export type Entry = {
  input?: number
  output?: number
  read?: number
  write?: number
  writeTimes?: number
  long?: { over?: number; times?: number; output?: number }
  lookback?: number | 'unlimited'
  lookbackCounts?: 'items'
  ttl?: number
  summaryThreshold?: number
  compaction?: Partial<Compaction>
  providers?: Record<string, Entry>
  source?: string
}
type Family = Entry & { models?: Record<string, Entry> }
type Creator = Entry & { families?: Record<string, Family> }
export type ModelFile = Record<string, Creator>

export const LAYERS = ['local', 'org', 'remote', 'stock'] as const
export type Layer = (typeof LAYERS)[number]
export const ROOT = path.resolve(import.meta.dirname, '..')
export const fileOf = (dir: string, layer: Layer) => path.join(dir, `models.${layer}.json`)

// Names are compared without case, with `/`, `.`, `_` and `-` alike and
// without a context-size suffix (-1m, -200k), which doesn't change the price.
const norm = (s: string) => s.toLowerCase().replace(/[-_./]\d+[km]$/, '').replace(/[/._]/g, '-')
// A name's family: the name without its version numbers, gpt-6.2-sol's gpt-sol
// and claude-haiku-4-5-20251001's claude-haiku.
export const familyOf = (name: string) =>
  norm(name)
    .split('-')
    .filter((t) => !/^v?\d+$/.test(t))
    .join('-')
// A key matches a name that is it or ends with it after a separator, so a
// router's or gateway's name finds its model (openai/gpt-6-luna,
// bedrock-claude-opus-4-6, claude-opus-4.6-1m); the longest such key wins.
const ends = (name: string, key: string) => name === key || name.endsWith('-' + key)

// A file's whole-line // comments are dropped before it's read as JSON.
export function parse(text: string, file: string): ModelFile {
  let f: unknown
  try {
    f = JSON.parse(text.replace(/^[ \t]*\/\/.*$/gm, ''))
  } catch (err) {
    throw new Error(`${file}: not JSON: ${(err as Error).message}`)
  }
  if (!isObject(f)) throw new Error(`${file}: not an object of creators`)
  for (const [c, creator] of Object.entries(f)) {
    check(creator, `${file}: ${c}`, ['families'])
    for (const [fam, family] of Object.entries((creator as Creator).families ?? {})) {
      check(family, `${file}: ${c}: ${fam}`, ['models'])
      for (const [m, model] of Object.entries((family as Family).models ?? {})) {
        check(model, `${file}: ${m}`, [])
        if (!ends(familyOf(m), norm(fam))) throw new Error(`${file}: ${m} is filed under family ${fam}, but its family is ${familyOf(m)}`)
      }
    }
  }
  return f as ModelFile
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const count = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0
const FIELDS: Record<string, (v: unknown) => boolean> = {
  input: count,
  output: count,
  read: count,
  write: count,
  writeTimes: count,
  ttl: count,
  summaryThreshold: count,
  lookback: (v) => count(v) || v === 'unlimited',
  lookbackCounts: (v) => v === 'items',
  source: (v) => typeof v === 'string',
}
const PARTS: Record<string, Record<string, (v: unknown) => boolean>> = {
  long: { over: count, times: count, output: count },
  compaction: { at: count, kept: (v) => count(v) || v === 'prompts', summary: count, summarized: count, cold: (v) => v === true, ms: count },
}
// Checks an entry's fields, and with `children` the key its level nests.
function check(e: unknown, where: string, children: string[], provider = false): void {
  if (!isObject(e)) throw new Error(`${where}: not an object`)
  for (const [k, v] of Object.entries(e)) {
    if (children.includes(k)) {
      if (!isObject(v)) throw new Error(`${where}: ${k} is not an object`)
    } else if (k === 'providers' && !provider) {
      if (!isObject(v)) throw new Error(`${where}: providers is not an object`)
      for (const [p, pe] of Object.entries(v)) check(pe, `${where}: providers: ${p}`, [], true)
    } else if (FIELDS[k]) {
      if (!FIELDS[k](v)) throw new Error(`${where}: ${k} is ${JSON.stringify(v)}`)
    } else if (PARTS[k]) {
      if (!isObject(v)) throw new Error(`${where}: ${k} is not an object`)
      for (const [s, sv] of Object.entries(v)) if (!PARTS[k][s]?.(sv)) throw new Error(`${where}: ${k}.${s} is ${PARTS[k][s] ? JSON.stringify(sv) : 'not a field'}`)
    } else throw new Error(`${where}: ${k} is not a field`)
  }
}

// The layers that are there, highest first.
export type Table = { layer: Layer; file: string; models: ModelFile }[]

// Under node's test runner, which sets NODE_TEST_CONTEXT in each test file's
// process and so in the processes it starts, such as a test's proxy, the
// repo's folder gives the stock file alone: what the tests see doesn't
// depend on this machine's price feed or local and org files. A test of the
// layers builds them in a folder of its own.
const stockOnly = (dir: string) => dir === ROOT && !!process.env.NODE_TEST_CONTEXT

// The remote, org and local files are added over stock in turn, and one that
// can't be read, or leaves some model's entry incomplete, is left out: a file
// written by a newer shaver, edited by hand or corrupted. `unread` names each
// and why, `used` the files in force, top first. The stock file comes with
// this code, so it must read.
export function loaded(dir = ROOT): { table: Table; used: string[]; unread: Unread[] } {
  const t: Table = []
  const unread: Unread[] = []
  for (const layer of stockOnly(dir) ? (['stock'] as const) : [...LAYERS].reverse()) {
    const file = fileOf(dir, layer)
    if (!existsSync(file)) continue
    try {
      const next = [{ layer, file, models: parse(readFileSync(file, 'utf8'), file) }, ...t]
      for (const l of next) if (l.layer !== 'stock') for (const name of keysIn(l.models)) complete(resolveIn(next, name), `${l.file}: ${name}`)
      t.unshift(next[0])
    } catch (err) {
      if (layer === 'stock') throw err
      unread.push({ file: path.basename(file), reason: (err as Error).message.replace(`${file}: `, '') })
    }
  }
  return { table: t, used: t.map((l) => path.basename(l.file)), unread }
}
export const load = (dir = ROOT): Table => loaded(dir).table

// A resolved entry must be whole where it's there at all.
export function complete(r: Resolved, where: string): void {
  const e = r.entry
  for (const p of [e, ...Object.values(e.providers ?? {}).map((pe) => ({ ...e, ...pe }))]) {
    const priced = ['input', 'output', 'read'].filter((k) => p[k as keyof Entry] !== undefined)
    if (priced.length && priced.length < 3) throw new Error(`${where}: a price needs input, output and read; it has only ${priced.join(', ')}`)
  }
  if (e.long && (e.long.over === undefined || e.long.times === undefined)) throw new Error(`${where}: long needs over and times`)
  const c = e.compaction
  if (c && ['at', 'kept', 'summary', 'ms'].some((k) => c[k as keyof Compaction] === undefined)) throw new Error(`${where}: compaction needs at, kept, summary and ms`)
}

const keysIn = (f: ModelFile) => Object.values(f).flatMap((c) => Object.values(c.families ?? {}).flatMap((fam) => Object.keys(fam.models ?? {})))

// Where in a file a name is found: its model's key, its family and creator.
function find(f: ModelFile, name: string): { creator?: string; family?: Family; model?: Entry; key?: string } {
  const n = norm(name)
  const fam = familyOf(name)
  let best: { creator: string; family: Family; model?: Entry; key?: string; len: number } | undefined
  for (const [c, creator] of Object.entries(f))
    for (const [fk, family] of Object.entries(creator.families ?? {})) {
      for (const [mk, model] of Object.entries(family.models ?? {})) {
        // A model's key wins over any family's.
        const len = 1e6 + norm(mk).length
        if ((mk === name || ends(n, norm(mk))) && len > (best?.len ?? -1)) best = { creator: c, family, model, key: mk, len }
      }
      if (ends(fam, norm(fk)) && norm(fk).length > (best?.len ?? -1)) best = { creator: c, family, len: norm(fk).length }
    }
  return best ?? {}
}

// An entry with another's over it: nested fields merge field by field.
function over(a: Entry, b: Entry | undefined, from: Record<string, Layer>, layer: Layer): Entry {
  if (!b) return a
  const out: Record<string, unknown> = { ...a }
  for (const [k, v] of Object.entries(b)) {
    if (k === 'families' || k === 'models') continue
    out[k] = k === 'providers' ? mergeProviders(a.providers, v as Record<string, Entry>) : isObject(v) ? { ...(a[k as keyof Entry] as object), ...v } : v
    if (k !== 'source') from[k] = layer
  }
  return out as Entry
}
const mergeProviders = (a: Record<string, Entry> = {}, b: Record<string, Entry>) => {
  const out = { ...a }
  for (const [p, e] of Object.entries(b)) out[p] = over(out[p] ?? {}, e, {}, 'stock')
  return out
}

// A model's merged entry, and the layer each field came from where that isn't
// stock; `key` the model's own key where some layer has one.
export type Resolved = { entry: Entry; from: Record<string, Layer>; key?: string; family?: boolean }
export function resolveIn(t: Table, name: string): Resolved {
  const found = t.map((l) => ({ layer: l.layer, models: l.models, ...find(l.models, name) }))
  // The creator is the first layer's, highest first, that files the name.
  const creator = found.find((f) => f.creator)?.creator
  let entry: Entry = {}
  const from: Record<string, Layer> = {}
  for (const f of [...found].reverse()) {
    const own: Record<string, Layer> = {}
    for (const e of [creator ? f.models[creator] : undefined, f.creator === creator ? f.family : undefined, f.creator === creator ? f.model : undefined]) entry = over(entry, e, own, f.layer)
    if (f.layer !== 'stock') Object.assign(from, own)
  }
  const key = found.find((f) => f.key)?.key
  return { entry, from, ...(key && { key }), ...(!!creator && { family: true }) }
}

// An entry as the proxy uses it, for a provider where one is pinned.
export function modelFrom(e: Entry, provider?: string): Model {
  const { providers, ...rest } = e
  const p = { ...rest, ...(provider ? providers?.[provider] : undefined) }
  // A model with no write price of its own writes at its writeTimes, which it
  // can have from its family or creator, so a dated or remote-only name
  // (gpt-5.4-2026-03-05) writes at the rate its family does.
  const write = p.write ?? (p.input !== undefined && p.writeTimes !== undefined ? Math.round(p.input * p.writeTimes * 1e6) / 1e6 : undefined)
  const price: Price | undefined =
    p.input === undefined || p.output === undefined || p.read === undefined
      ? undefined
      : { input: p.input, output: p.output, read: p.read, ...(write !== undefined && { write }), ...(p.long && { long: p.long as Price['long'] }) }
  return {
    ...DEFAULT,
    ...(price && { price }),
    ...(p.lookback !== undefined && { lookback: p.lookback === 'unlimited' ? Infinity : p.lookback }),
    ...(p.lookbackCounts && { lookbackCounts: p.lookbackCounts }),
    ...(p.ttl !== undefined && { ttl: p.ttl }),
    ...(p.summaryThreshold !== undefined && { summaryThreshold: p.summaryThreshold }),
    ...(p.compaction && { compaction: p.compaction as Compaction }),
  }
}

// The table in use: read at start, and again when the feed writes the remote
// layer (feed.ts), with the files it left out (loaded).
let inUse = loaded()
let table: Table = inUse.table
const resolved = new Map<string, Resolved>()
export function use(l: ReturnType<typeof loaded>): void {
  inUse = l
  table = l.table
  resolved.clear()
}
export const tableInUse = () => table
export const modelFilesInUse = () => inUse

export function resolve(name: string): Resolved {
  if (typeof name !== 'string') return { entry: {}, from: {} }
  let r = resolved.get(name)
  if (!r) resolved.set(name, (r = resolveIn(table, name)))
  return r
}

// The key of the model a name finds in some layer; none where only its family
// is known, or nothing.
export const entryOf = (name: string): string | undefined => resolve(name).key
// Whether the name's model or family is in some layer, so its cache is modelled.
export const known = (name: string): boolean => !!resolve(name).family
export const modelKeys = (t: Table = table): string[] => [...new Set(t.flatMap((l) => keysIn(l.models)))]

// What a journal records of the entry a request was priced and cached on
// (stats.ts, Sent.modelEntry); nothing for a model no file knows.
export function recorded(name: string): { modelEntry?: Entry; modelLayers?: Record<string, Layer> } {
  const r = resolve(name)
  return { ...(Object.keys(r.entry).length && { modelEntry: r.entry }), ...(Object.keys(r.from).length && { modelLayers: r.from }) }
}

export const modelOf = (name: string, provider?: string): Model => modelFrom(resolve(name).entry, provider)

// The model a journaled request was priced on: its recorded entry (stats.ts,
// Stats.modelEntry), so a later change to the model files doesn't reprice it.
// BACKCOMPAT(2026-12-01)
//   Before: journals didn't record the entry.
//   Shim: a request without one is priced on the files in use now.
//   Remove when: journals from before 2026-12-01 are no longer read.
export const modelFor = (s: { model: string; provider?: string; modelEntry?: Entry }): Model => (s.modelEntry ? modelFrom(s.modelEntry, s.provider) : modelOf(s.model, s.provider))

// How long entries last, in ms: `ttl` (what the request's breakpoints asked
// for, trim.ts, markedTtl, else the model's), but never past --cache-ttl-seconds.
export const lifetimeMs = (ttl: number | undefined, capMs: number) => Math.min(capMs, (ttl ?? Infinity) * 1000)
