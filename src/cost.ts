// What a conversation's requests cost, and what they would have cost without
// the proxy, from its journal (journal.ts) and nothing more: each line holds
// the request's usage as the API reported it, and the stats it leaves give the
// prompt's size now (inputTokens) and without the trims (inputTokens +
// removedTokens).
//
// Without the proxy the prompt would also hold the tool definitions it
// deferred, in the base, and where the client compacts by itself (Model's
// compaction), the conversation would not have grown past that: the
// counterfactual keeps its own size, growing as the client's conversation
// grows, and once the prompt passes the compaction's limit the client
// compacts it, as a request reading the whole prompt and answering with a
// summary, and the conversation after the base keeps what that compaction
// keeps. That request, and the wait for it, are what the proxy saved.
//
// Where the client compacts with the proxy (Stats.compacted), the prompt
// without it compacts then too, unless it already holds less, and both are
// as cold past the base.
//
// Each request, against the journal's previous one:
// - Cold (none, or the cache's TTL has passed since): it reads what this one
//   read, with the deferred tools if that was the base, and writes the rest.
// - Warm and advanced, or sent with tool or skill rules other than the
//   previous one's (Sent.defs.shaves): it reads all the previous prompt was,
//   or the base after a compaction, and writes the rest.
// - Warm and read from the cache: it reads as far as this one, plus all the
//   proxy took out, up to what the previous prompt was.
// - Otherwise, a miss without a trim, as cold.
// Output is the same either way.
//
// The saving is told by type of trim. Each base shave's is what the request
// would cost without it alone. The rest is the conversation's, shared by the
// tokens each type of trim has taken out so far (stats.ts, removedByType), or
// on a request that trims, by what it takes out, since its rewriting is that
// trim's cost. On one whose rules changed, the rest goes to the shaves whose
// rules did, the rewriting being theirs.

import { lifetimeMs, modelFor, PROMPTS_KEPT, writePrice, type Compaction, type Entry, type Price } from './models.ts'
import { keptTokens } from './compact-keep.ts'
import { BASE, baseOf, promptsOf, removedByType, type Stats } from './stats.ts'

export type Usage = {
  input_tokens: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number }
  output_tokens?: number
  // The thinking part of output_tokens, with the thinking-token-count beta,
  // which Claude Code sends.
  output_tokens_details?: { thinking_tokens?: number }
  // Web searches the API ran for the answer, billed by the search.
  server_tool_use?: { web_search_requests?: number }
}

// Dollars a web search (Anthropic's price, as Claude Code's own costUSD
// counts it; scripts/check-costs.ts).
const SEARCH = 0.01
const searches = (u: Usage) => (u.server_tool_use?.web_search_requests ?? 0) * SEARCH


export type Tokens = { uncached: number; reads: number; writes: number; output: number }
// The prompt without the proxy, after a request: its tokens past the base,
// those of the client's own (untrimmed) prompt, and how much of it the cache
// holds for the next request.
export type Context = { rest: number; client: number; cached: number }
// Dollars, without the proxy and as it was, and the difference by type of
// trim (BASE's, and stats.ts, removedByType's); the compactions the proxy
// saved, and the time they'd have taken. `removed` is the tokens each type
// of trim has taken out so far.
// `priced` and `unpriced` count the requests whose model had a price when
// made and those whose model had none, which add nothing to the dollars.
export type Cost = { without: number; actual: number; saved: Record<string, number>; compactions: number; waitMs: number; context?: Context; removed?: Record<string, number>; priced?: number; unpriced?: number }

// Prices of 0, for a request whose model has none: it adds no dollars, but the
// prompt without the shaver still grows, caches and compacts with it, so the
// requests after it are priced against the right prompt.
const NO_PRICE: Price = { input: 0, output: 0, read: 0 }

// A cost with one more request counted as priced or not.
const tally = (c: Cost, priced: boolean): Cost => (priced ? { ...c, priced: (c.priced ?? 0) + 1 } : { ...c, unpriced: (c.unpriced ?? 0) + 1 })

// A cost to show: none where it has requests but none of them priced.
export const shown = (c: Cost | undefined): Cost | undefined => (c && (c.priced || !c.unpriced) ? c : undefined)

// A base shave's tokens: its bytes at the base's tokens a byte.
const shaved = (s: Stats, bytes = 0) => (s.defs && bytes ? ((s.tokens[s.defs.key] ?? 0) * bytes) / (s.defs.systemPrompt + s.defs.tools) : 0)

// A request's base without the proxy: with the tool definitions it deferred
// and the skill list it shortened.
// Blind spot: the ToolSearch request that loads a deferred tool, a cost of
// deferring, isn't charged to it.
const baseWithout = (s: Stats) => (s.defs ? baseOf(s) + shaved(s, s.defs.deferred) + shaved(s, s.defs.skills) : 0)
// The client's own (untrimmed) prompt past the base, but the deferred tools
// its messages load (Sent.defs.loaded): the API expands each into the
// conversation, while without the proxy each is in the base already. Before
// 2026-12-16 they weren't journaled, so the estimate pays for them twice
// there, overstating the saving by about their size a request.
const clientRest = (s: Stats) => s.inputTokens + (s.removedTokens ?? 0) - (s.defs ? baseOf(s) + shaved(s, s.defs.loaded) : 0)
// The prompt without the proxy after a request, before any compaction.
const contextOf = (s: Stats): Context => ({ rest: clientRest(s), client: clientRest(s), cached: baseWithout(s) + clientRest(s) })

// What the request would have sent without the proxy, and the prompt then,
// whether the client compacts after it. Without the prompt before it, that
// is the previous request's as the client sent it.
export function without(prev: Stats | undefined, s: Stats, u: Usage, ttlMs: number, ctx = prev && contextOf(prev), compaction?: Compaction): { tokens: Tokens; context: Context; compacted: boolean } {
  const reads = u.cache_read_input_tokens ?? 0
  const base = baseWithout(s)
  const client = clientRest(s)
  const rest = ctx ? Math.min(s.compacted ? ctx.rest : ctx.rest + client - ctx.client, client) : client
  const all = base + rest
  const uncached = u.input_tokens
  const warm = prev && ctx && !s.compacted && Date.parse(s.time) - Date.parse(prev.time) <= ttlMs
  const advanced = warm && ((s.removedTokens ?? 0) !== (prev.removedTokens ?? 0) || reshaved(prev, s).length > 0)
  const read = warm && !advanced && reads >= s.inputTokens / 2
  const r = Math.min(all - uncached, advanced ? ctx.cached :read ? Math.min(ctx.cached, reads + all - s.inputTokens) : reads && reads + base - (s.defs ? baseOf(s) : 0))
  const tokens = { uncached, reads: r, writes: all - uncached - r, output: u.output_tokens ?? 0 }
  if (compaction && all > compaction.at) return { tokens, context: { rest: keptOf(compaction, s, rest), client, cached: compaction.cold ? 0 : base }, compacted: true }
  return { tokens, context: { rest, client, cached: all }, compacted: false }
}

// The base shaves whose rules a request was sent with changed since the one
// before.
const reshaved = (prev: Stats | undefined, s: Stats): string[] => {
  const [was, now] = [prev?.defs?.shaves, s.defs?.shaves]
  return was && now ? (['tools', 'skills'] as const).filter((t) => was[t] !== now[t]).map((t) => `${t}-shaved`) : []
}

// What a compaction keeps past the base besides its summary: what the journal
// folded of the client's messages (compact-keep.ts), at the request's tokens
// a byte, or else the model's figure.
const keptBy = (c: Compaction, s: Stats): number | 'prompts' => {
  if (c.kept === 'prompts' || !s.keep) return c.kept
  const sent = s.messages.reduce((n, p) => n + Object.values(p.kinds).reduce((a, b) => a + b, 0), 0) + (s.defs ? s.defs.systemPrompt + s.defs.tools : 0)
  return (sent && keptTokens(s.keep, s.inputTokens / sent)) || c.kept
}

// What a compaction keeps of the prompt past the base, the client's user
// messages being what the shaverless prompt's are: the policy trims none.
// scripts/backtest-shaver.ts follows the same rules with the messages
// themselves; there, a `kept` compaction starts at an answer and keeps at
// least the last round, so it can keep more or less than `kept`.
const keptOf = (c: Compaction, s: Stats, rest: number) => {
  const kept = keptBy(c, s)
  return Math.min(rest, (kept === 'prompts' ? Math.min(promptsOf(s), PROMPTS_KEPT) : kept) + (c.summarized ?? c.summary))
}

// A request's tokens in dollars; writes at the hour's price but for the share
// written for 5 minutes, or at the model's own write price (models.ts, writePrice).
function dollars(p: Price, t: Tokens, short: number): number {
  const long = p.long && t.uncached + t.reads + t.writes > p.long.over ? p.long : undefined
  const writes = short * writePrice(p, true) + (t.writes - short) * writePrice(p, false)
  return ((t.uncached * p.input + t.reads * p.read + writes) * (long?.times ?? 1) + t.output * p.output * (long?.output ?? long?.times ?? 1)) / 1e6
}

// What a request the client never saw cost, as a summary fork (summary.ts),
// at the model entry recorded with it where there is one (models.ts, modelFor);
// nothing for a model with no price.
export function spent(model: string, provider: string | undefined, u: Usage, entry?: Entry): number {
  const p = modelFor({ model, provider, modelEntry: entry }).price
  const t: Tokens = { uncached: u.input_tokens, reads: u.cache_read_input_tokens ?? 0, writes: u.cache_creation_input_tokens ?? 0, output: u.output_tokens ?? 0 }
  return p ? dollars(p, t, u.cache_creation?.ephemeral_5m_input_tokens ?? 0) + searches(u) : 0
}

// The cost so far with a request's added, given the stats it leaves, the stats
// before it, its usage, and whether the request after it is the client's
// compaction. A request whose model has no price adds no dollars (NO_PRICE),
// searches included, and is counted as unpriced.
export function add(c: Cost | undefined, prev: Stats | undefined, s: Stats, u: Usage, ttlMs: number, compactsNext = false): Cost | undefined {
  let m = modelFor(s)
  if (!c) return undefined
  const p = m.price ?? NO_PRICE
  const search = m.price ? searches(u) : 0
  // The TTL the proxy's cache model used for the request (server.ts, prepare).
  const ttl = lifetimeMs(s.ttl ?? m.ttl, ttlMs)
  const actual: Tokens = { uncached: u.input_tokens, reads: u.cache_read_input_tokens ?? 0, writes: u.cache_creation_input_tokens ?? 0, output: u.output_tokens ?? 0 }
  const short = (t: Tokens) => (ttl > 300_000 ? 0 : t.writes)
  // Compacting where the request's harness said it would (stats.ts, compactAt).
  if (s.compactAt !== undefined) m = { ...m, compaction: s.compactAt === null || !m.compaction ? undefined : { ...m.compaction, at: s.compactAt } }
  // The client's own compaction, this request or the next, is the one the
  // prompt without the shaver makes too: it reads that prompt whole, and the
  // request after it starts from what it kept (Stats.compacted). So none is
  // modelled around it, where one modelled before it priced it as a request
  // on a prompt already compacted.
  if (s.compaction || compactsNext) m = { ...m, compaction: undefined }
  const wo = without(prev, s, u, ttl, c.context, m.compaction)
  const all = wo.tokens.uncached + wo.tokens.reads + wo.tokens.writes
  const compaction: Tokens = { uncached: 0, reads: all, writes: 0, output: m.compaction?.summary ?? 0 }
  // What the request without the shaver paid for n tokens `at` tokens in: the
  // prompt was read from the front, so as many as reads reach past `at` were
  // read and the rest written. The base shaves sit at the front, the tokens
  // the conversation's trims took out past the base. A compaction's reading
  // them counts with the conversation, whose growth it comes from.
  const withoutRequest = dollars(p, wo.tokens, short(wo.tokens))
  const saving = (n: number, at: number) => {
    const read = Math.min(n, Math.max(0, wo.tokens.reads - at))
    const less: Tokens = { ...wo.tokens, reads: wo.tokens.reads - read, writes: wo.tokens.writes - (n - read) }
    return withoutRequest - dollars(p, less, short(less))
  }
  const [deferred, skills] = [shaved(s, s.defs?.deferred), shaved(s, s.defs?.skills)]
  const base = [saving(deferred, 0), saving(skills, deferred)]
  const withoutAll = withoutRequest + (wo.compacted ? dollars(p, compaction, 0) : 0)
  // Writes priced by the response's breakdown by TTL, else at the request's.
  const actualRequest = dollars(p, actual, u.cache_creation ? (u.cache_creation.ephemeral_5m_input_tokens ?? 0) : short(actual))

  // A journal begun after the stats holds what was taken out before it with
  // no type. The client's compaction leaves none of it.
  const before = s.compacted ? {} : { ...c.removed, ...(!prev && s.removedTokens && { other: s.removedTokens }) }
  const trimmed = prev && !s.compacted && (s.removedTokens ?? 0) !== (prev.removedTokens ?? 0) ? removedByType(prev, s) : {}
  const removed = { ...before }
  for (const [t, n] of Object.entries(trimmed)) removed[t] = (removed[t] ?? 0) + n
  const positive = (r: Record<string, number>) => Object.entries(r).filter(([, n]) => n > 0)
  let rest = withoutAll - actualRequest - base[0] - base[1]
  const saved = { ...c.saved }
  const credit = (t: string, v: number) => v && (saved[t] = (saved[t] ?? 0) + v)
  BASE.forEach((t, i) => credit(t, base[i]))
  // A request that trims still gains from the trims before it: what the
  // request without the shaver paid for the tokens they took out that it
  // still held, as a base shave is, shared by what each type took out. The
  // trim's own types take what's left, its rewrite with it.
  if (positive(trimmed).length) {
    const sum = (r: Array<[string, number]>) => r.reduce((n, [, w]) => n + w, 0)
    const held = Math.max(0, all - s.inputTokens - deferred - skills - sum(positive(trimmed)))
    const earlier = saving(held, baseWithout(s))
    for (const [t, n] of positive(before)) credit(t, (earlier * n) / sum(positive(before)))
    if (positive(before).length) rest -= earlier
  }
  const changed = reshaved(prev, s)
  const by = changed.length ? changed.map((t) => [t, 1] as [string, number]) : positive(trimmed).length ? positive(trimmed) : positive(removed).length ? positive(removed) : [['other', 1] as [string, number]]
  const weight = by.reduce((n, [, w]) => n + w, 0)
  for (const [t, w] of by) credit(t, (rest * w) / weight)
  // Once the prompt without the shaver compacts, what was taken out before
  // would have been summarised away but for what the compaction keeps of it,
  // so it weighs that much against what's taken out after: the share of the
  // prompt past the base the newest messages kept are. Keeping the user's
  // messages keeps none of it.
  const keptShare = (c: Compaction) => {
    const kept = keptBy(c, s)
    return kept === 'prompts' ? 0 : Math.min(1, kept / Math.max(1, all - baseWithout(s)))
  }
  if (wo.compacted) for (const t in removed) removed[t] *= keptShare(m.compaction!)
  // Searches cost the same with the shaver or without, so they save nothing.
  return tally(
    {
      ...c,
      without: c.without + withoutAll + search,
      actual: c.actual + actualRequest + search,
      saved,
      compactions: c.compactions + (wo.compacted ? 1 : 0),
      waitMs: c.waitMs + (wo.compacted ? m.compaction!.ms : 0),
      context: wo.context,
      removed,
    },
    !!m.price,
  )
}

// The cost of the requests each stats line follows, given as each line's stats
// and the usage it holds. Lines from before the journal held usage count for
// nothing.
export function cost(lines: Iterable<{ stats: Stats; usage?: Usage; resent?: true; compactsNext?: true }>, ttlMs: number): Cost | undefined {
  let c: Cost | undefined = { without: 0, actual: 0, saved: {}, compactions: 0, waitMs: 0 }
  let prev: Stats | undefined
  for (const { stats: s, usage: u, resent, compactsNext } of lines) {
    if (u) c = resent ? addResent(c, s, u) : add(c, prev, s, u, ttlMs, compactsNext)
    prev = before(s)
  }
  return c
}

// The cost so far with a resent request's added (journal.ts): sent as it
// came, it cost what it would have without the proxy. Nothing, counted as
// unpriced, for a model with no price, as with add.
export function addResent(c: Cost | undefined, s: Stats, u: Usage): Cost | undefined {
  if (!c) return undefined
  const v = spent(s.model, s.provider, u, s.modelEntry)
  return tally({ ...c, without: c.without + v, actual: c.actual + v }, !!modelFor(s).price)
}

// The cost so far with a bare line's request added (journal.ts): sent as it
// came or cut off, it's counted as costing what it would have without the
// proxy, at its own model, as a summary fork is; nothing, counted as unpriced,
// for one with no price.
export function addBare(c: Cost | undefined, b: { model: string; provider?: string; usage?: Usage; modelEntry?: Entry }): Cost | undefined {
  if (!c || !b.usage) return c
  const v = spent(b.model, b.provider, b.usage, b.modelEntry)
  return tally({ ...c, without: c.without + v, actual: c.actual + v }, !!modelFor({ model: b.model, provider: b.provider, modelEntry: b.modelEntry }).price)
}

// What add reads of the stats before a request, copied, since a journal's
// history changes its stats in place: the plain fields and the base's and the
// parts' tokens, which it reads only when the stats have a base.
export const before = (s: Stats): Stats => (s.defs ? { ...s, tokens: Object.fromEntries([s.defs.key, ...s.messages.map((p) => p.key)].filter((k) => k in s.tokens).map((k) => [k, s.tokens[k]])) } : { ...s })
