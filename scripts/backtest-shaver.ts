// Backtests how many later requests a trim's savings are counted over (the
// horizon H in trim.ts, decide). Each logged conversation's requests are
// rebuilt untrimmed, as in replay.ts, then trimmed afresh under the live
// policy with each horizon: the model's own (models.ts), the earlier ones
// (5, and min(20, 0.6n)), and the model's with other caps on the requests
// since the last trim, and with no message trims at all (the system prompt
// and tools still shaved as the proxy sent them; scripts/stats-from-logs.ts
// gives the cost without the shaver). Each request is priced with the cache
// model (positionsOf, readThrough) and its model's prices, in tokens at the
// input price, its chars converted at its own reported tokens a char. Only
// the messages are priced: the base is the same under every horizon. The
// proxy's forced trim before the client compacts is made as the policy has
// it (server.ts, prepare). The model's actions are held fixed, but a trim
// that takes a result it uses again is charged a re-read (rereads.ts finds
// the uses): where the response to a request quotes a result the logged
// request held whole and this horizon's doesn't, it pays for one more request,
// reading the prompt as this horizon sent it, writing REREAD_SHARE of the
// result again and REREAD_OUTPUT tokens of output. The result then stands for
// as many requests as it first stood here. A logged re-read the horizon makes
// needless, keeping what the logged request had taken, is credited the same,
// with the re-read's result and the logged output; only the result where its
// response made other calls too. None is charged or credited after the
// horizon's own compaction; --no-rereads leaves them out. The anchor goes on
// as in server.ts (prepare),
// assuming a spare breakpoint, and so do summary records: each one from when
// it was made, applied on a cold cache. A record a later one replaced isn't
// kept, so it is missed while it stood. The rebuild uses the messages as
// received where they were logged (server.ts, received), and as sent before
// that. Each conversation's line is printed as it finishes, the totals at the
// end; --out writes each request's cost too. Every horizon is priced under
// POLICY (else the repo's layered policy). Where every request of a conversation names the
// policy it ran under (log.ts, writePolicy), it is also priced as the proxy
// ran it, each request under its own policy at its model's horizon, and the
// horizons' percentages are against that; elsewhere they're against the
// model's horizon under POLICY. --validate checks the backtest instead: see
// below.
// Each horizon's client compacts as it would (cost.ts does the same for the
// cost without the shaver): once a request's prompt, as that horizon sent it,
// is past the client's limit, it pays for a compaction request, the prompt
// read and the summary written, and its later requests send the summary and
// what the compaction keeps (models.ts, Compaction) in place of what came
// before. The limit is each request's journaled compactAt (autocompact.ts),
// else its model's; --compact-at overrides it, --no-compaction leaves it out.
// A compaction the client really made stands in every horizon, and one is
// never made just before it; one a horizon would have avoided isn't, so
// horizons that trim more are still charged the client's own. Summary
// records aren't applied after a horizon's own compaction.
// A Codex request is anchored with explicit breakpoints, as the proxy anchors
// it by default; --no-codex-breakpoints leaves it unanchored, as
// SHAVER_CODEX_BREAKPOINTS=0 does.
// --best-horizon adds a row with each conversation's cheapest of a grid of
// horizons (GRID), each run with a breakpoint on every block but thinking, so
// each request reads all it shares with any live entry, however far back. The
// policy still sets what's trimmed; only when trims are made varies, chosen
// with hindsight. Afterwards, which horizons won how many conversations.
// --memo-checks runs the memos' checks (memo.ts), with each request's messages'
// contents frozen, and reports their tallies; it runs about as slowly as
// with no memos.
// Usage: [POLICY=<file>] bin/node-wrapper scripts/backtest-shaver.ts [--validate] [--since ISO] [--until ISO] [--first n] [--horizons JSON] [--compact-at tokens] [--no-compaction] [--no-rereads] [--no-codex-breakpoints] [--best-horizon] [--memo-checks] [--out file.jsonl] [proxy-data/logs/<conversation> ...]
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { blocks, clockOf, heldTo, type ApiMsg, type Block, type Clock } from '../src/items.ts'
import { ccVersion, folded, keptTokens, type Keep } from '../src/compact-keep.ts'
import { harnessOf, NO_CONVENTIONS, type Harness } from '../src/harness.ts'
import { history } from '../src/journal.ts'
import { modelFilesInUse, modelFor, PROMPTS_KEPT, ROOT, SINCE, type Model } from '../src/models.ts'
import { forcedTrimOf, layeredPolicy, loadPolicy, policyNow, textRules, type PartRules, type Policy } from '../src/policy.ts'
import { unreadWarning } from '../src/unread.ts'
import { isCompaction, isSideRequest, keyOf, promptTokens, type Stats, withoutSideRequest } from '../src/stats.ts'
import { mergedOf, promptHash, promptsOf, summarized, validChain, type Summary } from '../src/summary.ts'
import { messagesOf, objectsOf, receivedOf } from '../src/log.ts'
import { checks, contentsFrozen, newRequest, report } from '../src/memo.ts'
import { anchored, apply, counting, decide, entriesOf, fullyTrimmed, liveEnd, markedTtl, positionsOf, readThrough, settledEnd, sizeOf, trimmedInTurn, type Markable } from '../src/trim.ts'
import { RESPONSES } from '../src/responses.ts'
import { usesOf, wholeIn, type Uses } from './rereads.ts'

// A re-read, as measured on Nov 22, 2026 over 57 re-reads of results the proxy
// had removed: its result was 0.49× the earlier one's tokens in total, and its
// response's output a median 220 tokens.
const REREAD_SHARE = 0.5
const REREAD_OUTPUT = 220

const args = process.argv.slice(2)
const opt = (name: string) => {
  const i = args.indexOf(name)
  return i < 0 ? undefined : args.splice(i, 2)[1]
}
const validate = args.includes('--validate') && !!args.splice(args.indexOf('--validate'), 1)
// Validating against the decisions logged, only the client's own compactions.
const compacting = !(args.includes('--no-compaction') && !!args.splice(args.indexOf('--no-compaction'), 1)) && !validate
const rereading = !(args.includes('--no-rereads') && !!args.splice(args.indexOf('--no-rereads'), 1))
if (args.includes('--memo-checks') && !!args.splice(args.indexOf('--memo-checks'), 1)) checks.on = true
const compactAt = opt('--compact-at')
const codexBreakpoints = !(args.includes('--no-codex-breakpoints') && !!args.splice(args.indexOf('--no-codex-breakpoints'), 1))
const bestHorizon = args.includes('--best-horizon') && !!args.splice(args.indexOf('--best-horizon'), 1)
const fromTime = opt('--since') ?? ''
const until = opt('--until') ?? '9999'
const outFile = opt('--out')
const first = Number(opt('--first') ?? Infinity)
const root = path.join(import.meta.dirname, '..')
// The parts of a policy the backtest replays: the message rules, whether
// summary records are applied, when the oldest are merged into the memoir,
// and the forced trim before compaction.
type Rules = { rules: PartRules; summaryAt?: number; memoirAt?: number; forcing?: { proximity: number; saves: number } }
const rulesOf = (p: Policy): Rules => ({ rules: p.conversation_shaver_rules ?? {}, summaryAt: textRules(p).summary, memoirAt: textRules(p).memoir, forcing: forcedTrimOf(p) })
// How many of `chain`'s oldest records the memoir holds, as the proxy works
// it out on each record's arrival (server.ts, after a summary).
const mergedIn = (chain: readonly Summary[], memoirAt?: number) => (memoirAt ? chain.reduce((m, _, k) => mergedOf(chain.slice(0, k + 1), m, memoirAt), 0) : 0)
// POLICY is a whole policy, as --policy is to the proxy; else the repo's
// layered policy, as the proxy reads it (policy.ts, layeredPolicy), its files
// left as they are. A policy or model file it can't read stops it, rather
// than backtesting on the others as if they were the policy or the prices.
const layered = process.env.POLICY ? undefined : layeredPolicy(root)
if (layered?.unread.length) throw new Error(unreadWarning(root, layered))
if (modelFilesInUse().unread.length) throw new Error(unreadWarning(ROOT, modelFilesInUse()))
const policy = process.env.POLICY ? loadPolicy(process.env.POLICY) : layered?.policy
if (!policy) throw new Error(`no policy file at ${process.env.POLICY ?? root}`)
const given = rulesOf(policy)
const dirs = args.length ? args : readdirSync(path.join(root, 'proxy-data/logs'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(root, 'proxy-data/logs', d.name))

// Each request's model's horizon, as the proxy asks it (server.ts, prepare).
// `since` is the requests since the messages were last trimmed. Every
// horizon is 0 on a compaction (run), as its messages are never sent again.
const modelHorizon = (n: number, q: Req, since: number) => q.model.horizon(n, since)
const HORIZONS: [string, (n: number, q: Req, since: number) => number][] = [
  ['no message trims', () => -1], [`model (${SINCE}x since)`, modelHorizon], ['K=5', () => 5], ['min(20,0.6n)', (n) => Math.min(20, 0.6 * n)],
  ...[0.25, 0.4, 0.6, 1].map((c): [string, (n: number, q: Req, since: number) => number] => [`cap ${c}x since`, (n, _q, since) => Math.min(20, 0.6 * n, c * since)]),
]
// --horizons '[[label, [[from, k, slope, since?], ...]], ...]': piecewise-linear
// horizons over request numbers r = n + 1, each segment running from its
// first request with K = k + slope * (r - from), capped at since × the
// requests since the last trim where a segment gives `since`.
const pieces = opt('--horizons')
if (pieces) HORIZONS.splice(2, Infinity, ...(JSON.parse(pieces) as [string, [number, number, number, number?][]][]).map(([label, segs]): [string, (n: number, q: Req, since: number) => number] =>
  [label, (n, _q, since) => { const [from, k, slope, c] = segs.findLast(([f]) => f <= n + 1)!; const h = k + slope * (n + 1 - from); return Math.max(0, c === undefined ? h : Math.min(h, c * since)) }]))
// --best-horizon's horizons, each run with a breakpoint on every block (steps);
// the row is each conversation's cheapest of them.
type Horizon = (n: number, q: Req, since: number) => number
const GRID: [string, Horizon][] = [
  ...[1, 2, 3, 5, 8, 12, 20, 30, 50].map((k): [string, Horizon] => [`K=${k}`, () => k]),
  ...[0.25, 0.5, 0.75, 1, 1.5, 2].map((c): [string, Horizon] => [`${c}x since`, (_n, _q, since) => c * since]),
  ...[0.5, 1].map((c): [string, Horizon] => [`${c}x left`, (_n, q) => c * q.left]),
]
const gridded = new Set<Horizon>(GRID.map(([, f]) => f))
const BEST = 'best horizon (hindsight)'
if (bestHorizon) HORIZONS.push([BEST, () => { throw new Error('the best-horizon row is the grid\'s cheapest') }])
const won = new Map<string, number>()

// The messages with a breakpoint on every block thinking can't carry, up to
// the last breakpoint they already have: what's after it isn't written as
// sent, and marking it would charge it as a write. Each message marked whole
// is kept, so its blocks' worked-out prefixes are reused (trim.ts,
// prefixThrough).
const everywhereOf = new WeakMap<ApiMsg, ApiMsg>()
const markAll = (m: ApiMsg): ApiMsg => everywhereOf.get(m) ?? everywhereOf.set(m, { ...m, content: blocks(m).map((b) => (b.cache_control || b.type === 'thinking' || b.type === 'redacted_thinking' ? b : { ...b, cache_control: { type: 'ephemeral' } })) }).get(m)!
const everywhere = (ms: readonly ApiMsg[]): ApiMsg[] => {
  const last = ms.findLastIndex((m) => blocks(m).some((b) => b.cache_control))
  return ms.map((m, i) => (i < last ? markAll(m) : m))
}

// A message as sent without breakpoints (replay.ts, strip).
function strip(m: ApiMsg): ApiMsg {
  if (typeof m.content === 'string') return m
  const c = m.content
  if (c.length === 1 && c[0].type === 'text' && c[0].cache_control && Object.keys(c[0]).length === 3) return { ...m, content: String(c[0].text) }
  return { ...m, content: c.map(({ cache_control, ...b }) => b as Block) }
}
const same = (x: ApiMsg, y: ApiMsg) => x === y || JSON.stringify(strip(x)) === JSON.stringify(strip(y))

// Breakpoints go where the request had them, counted from the end (replay.ts, marked).
function marked(o: ApiMsg[], s: ApiMsg[]): ApiMsg[] {
  const out = o.map((m) => m)
  for (let k = 1; k <= Math.min(4, s.length, o.length); k++) {
    const sm = s.at(-k)!
    if (typeof sm.content === 'string' || !sm.content.some((b) => b.cache_control)) continue
    const om = out.at(-k)!
    if (typeof om.content === 'string') { out[out.length - k] = sm; continue }
    out[out.length - k] = { ...om, content: om.content.map((b, i) => (sm.content[i] as Block)?.cache_control ? { ...b, cache_control: (sm.content[i] as Block).cache_control } : b) }
  }
  return out
}

type Logged = { advanced: boolean; cacheState?: string; savedChars: number; rewriteChars: number; extraChars: number; forced?: boolean }
// `inputTokens`: the request's input as reported; `ratio`: its tokens a char,
// that input over the chars it sent (messages as `chars` counts them, system
// prompt and tools as logged), or its conversation's where none was reported;
// `base`: the bytes of its system prompt and tools sent; `at`: where its
// client compacts, null where it doesn't, from the journal; `forced`: whether
// the proxy forced a trim on it (server.ts, autocompact-trim); `estimate`:
// a prompt's tokens as the proxy would estimate them before sending it;
// `version`: Claude Code's (ccVersion); `output`: its output tokens;
// `policy`: the one the proxy logged it ran under, where it logged one;
// `left`: the requests after it up to the client's next compaction request,
// or to the conversation's end.
type Req = { left: number; time: string; model: Model; auto: boolean; markable?: Markable; msgs: ApiMsg[]; logged?: Logged; sent: ApiMsg[]; inputTokens?: number; ratio: number; base: number; at?: number | null; forced: boolean; estimate: (msgs: readonly ApiMsg[]) => number | undefined; version?: string; output?: number; policy?: Rules; side?: boolean }
type Thinking = Map<string, number>
type Conv = { reqs: Req[]; broken: number; logged: number; h?: Harness; thinking: Thinking; chain: Summary[]; uses: Uses }
// `cost`: tokens at the input price; `tokens`: each request's prompt as sent,
// estimated; `compacted`: the requests a compaction followed; `rereads`:
// those charged, `credited`: logged ones made needless.
type Tally = { cost: number; trims: number; costs: number[]; compactions: number; ms: number; tokens: number[]; compacted: number[]; rereads: number; credited: number }
// Messages' size as their positions are priced (trim.ts, sizeOf): a thinking
// block by its billed tokens, not its signature's chars, which are most of its
// JSON but bill a fraction of that. Converting at a ratio taken over raw JSON
// priced every other block ~10% low where thinking was kept.
const chars = (ms: readonly ApiMsg[], thinking: Thinking) => ms.reduce((n, m) => n + blocks(m).reduce((k, b) => k + sizeOf(b, thinking), 0), 0)
// Whether one request's messages go on from another's.
const extend = (next: readonly ApiMsg[], prev: readonly ApiMsg[]) => next.length > prev.length && same(next[prev.length - 1], prev.at(-1)!)

// One conversation's requests, rebuilt untrimmed: each is the rebuild of the
// latest earlier request it extends, plus what follows that request's last
// message in what it sent.
function rebuild(dir: string): Conv {
  const lines = readFileSync(path.join(dir, 'step_events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const requests = lines.filter((e) => e.event === 'request')
  const got = receivedOf(lines)
  const kept = requests.flatMap((e, n) => (messagesOf(e)?.length && e.tools !== undefined ? [n] : []))
  const all = kept.map((n) => requests[n])
  const objects = objectsOf(dir)
  // Each object is read once and shared by every request that sent it, so a
  // write into one would reach later requests: with the checks on, each is
  // frozen, its contents with it (below).
  const loaded = new Map<string, ApiMsg>()
  const read = (h: string): ApiMsg => {
    const m = JSON.parse(readFileSync(path.join(objects, h + '.json'), 'utf8'))
    return checks.on ? Object.freeze(m) : m
  }
  const load = (h: string): ApiMsg => loaded.get(h) ?? loaded.set(h, read(h)).get(h)!
  const sent = all.map((e) => messagesOf(e).map((p) => load(p.hash)) as ApiMsg[])
  const recv = kept.map((n, i) => (requests[n].received ? got[n].map(load) : sent[i]))
  const orig: ApiMsg[][] = []
  let broken = 0
  recv.forEach((s, n) => {
    for (let k = n - 1; k >= 0; k--) {
      const j = s.findLastIndex((m) => same(m, recv[k].at(-1)!))
      if (j >= 0) return orig.push([...orig[k], ...s.slice(j + 1).map(strip)])
    }
    if (n) broken++
    orig.push(s.map(strip))
  })
  const h = harnessOf(path.basename(dir).split('-')[0], {}) as Harness | undefined
  const trims = new Map(lines.filter((e) => e.event === 'compaction').map((e) => [e.time, e]))
  const forced = new Set(lines.filter((e) => e.event === 'autocompact-trim').map((e) => e.time))
  // Each model with the TTL the proxy counted its request at (server.ts,
  // prepare).
  // BACKCOMPAT(2026-12-12)
  //   Before: request lines didn't log the TTL counted at.
  //   Shim: it's read from the request's breakpoints, as the proxy then did.
  //   Remove when: logs from before 2026-12-12 are no longer read.
  const ttlOf = (e: { ttl?: number; system?: { hash: string }[] }, n: number) => e.ttl ?? markedTtl({ system: (e.system ?? []).map((b) => load(b.hash)), messages: sent[n] })
  const state = path.join(dir, '../../state', path.basename(dir) + '.json')
  // Where the client compacts, as the journal last had it at each request.
  const journal = state.replace(/\.json$/, '.journal.jsonl')
  // And the counts the proxy estimates a prompt's tokens from before sending
  // it (promptTokens): each key's, as they changed, and the base's key.
  const ats: [string, number | null][] = []
  const counts = new Map<string, [string, number | undefined][]>()
  const defs: [string, string][] = []
  let was = new Map<string, number>()
  for (const { stats: s } of existsSync(journal) ? history(journal) : []) {
    if (s.compactAt !== undefined) ats.push([s.time, s.compactAt])
    const now = new Map(Object.entries(s.tokens ?? {}))
    for (const [k, v] of now) if (was.get(k) !== v) counts.get(k)?.push([s.time, v]) ?? counts.set(k, [[s.time, v]])
    for (const k of was.keys()) if (!now.has(k)) counts.get(k)!.push([s.time, undefined])
    was = now
    defs.push([s.time, s.defs.key])
  }
  const atOf = (time: string) => ats.findLast(([t]) => t <= time)?.[1]
  // As the proxy estimates `msgs` before the request at `time`: none before
  // its first request is journaled.
  const estimateOf = (time: string) => (msgs: readonly ApiMsg[]): number | undefined => {
    const key = defs.findLast(([t]) => t < time)?.[1]
    if (key === undefined) return undefined
    const tokens: Record<string, number> = {}
    for (const k of [key, ...msgs.map(keyOf)]) {
      const v = counts.get(k)?.findLast(([t]) => t < time)?.[1]
      if (v !== undefined) tokens[k] = v
    }
    return promptTokens({ tokens, defs: { key } } as unknown as Stats, msgs)
  }
  const bytes = (xs?: { bytes?: number; deferred?: boolean }[]) => (xs ?? []).reduce((n, x) => n + (x.deferred ? 0 : x.bytes ?? 0), 0)
  // What each thinking block and counted tool call billed, as the proxy last
  // saved it (server.ts, State and recordedOf).
  const saved = existsSync(state) ? JSON.parse(readFileSync(state, 'utf8')) : {}
  const thinking: Thinking = new Map([...Object.entries<number>(saved.thinking ?? {}), ...Object.entries<number>(saved.calls ?? {}).map(([id, n]) => [`call:${id}`, n] as const)])
  // The chars each request sent: the messages' size as the backtest measures
  // it, since the log gives no bytes for them.
  const sentChars = all.map((e, n) => chars(sent[n], thinking) + bytes(e.system) + bytes(e.tools))
  const counted = all.flatMap((e, n) => (typeof e.inputTokens === 'number' && sentChars[n] ? [n] : []))
  if (all.length && !counted.length) throw new Error(`${path.basename(dir)}: no request reports its input tokens, so its chars can't be converted`)
  const convRatio = counted.reduce((x, n) => x + all[n].inputTokens, 0) / counted.reduce((x, n) => x + sentChars[n], 0)
  // Each policy logged, as the proxy loaded it (log.ts, writePolicy).
  const policies = new Map<string, Rules>()
  const policyOf = (h?: string) => (h === undefined ? undefined : policies.get(h) ?? policies.set(h, rulesOf(policyNow(JSON.parse(readFileSync(path.join(objects, h + '.json'), 'utf8'))))).get(h))
  const compactions = all.flatMap((_, n) => (isCompaction(orig[n]) ? [n] : []))
  const reqs = all.map((e, n): Req => ({ left: (compactions.find((c) => c > n) ?? all.length - 1) - n, time: e.time, model: ((ttl) => ({ ...modelFor({ model: e.model, provider: e.provider, modelEntry: e.modelEntry && JSON.parse(readFileSync(path.join(objects, e.modelEntry + '.json'), 'utf8')) }), ...(ttl && { ttl }) }))(ttlOf(e, n)), auto: e.protocol !== undefined && e.protocol !== 'messages', ...(e.protocol === 'responses' && codexBreakpoints && { markable: RESPONSES.markable }), msgs: marked(orig[n], sent[n]), logged: trims.get(e.time), sent: sent[n],
    ...(typeof e.inputTokens === 'number' && { inputTokens: e.inputTokens }), ratio: typeof e.inputTokens === 'number' && sentChars[n] ? e.inputTokens / sentChars[n] : convRatio, base: bytes(e.system) + bytes(e.tools), at: atOf(e.time), forced: forced.has(e.time), estimate: estimateOf(e.time),
    ...(h?.name === 'claude' && { version: ccVersion((e.system ?? []).map((b: { hash: string }) => load(b.hash))) }), ...(typeof e.outputTokens === 'number' && { output: e.outputTokens }), ...(e.policy !== undefined && { policy: policyOf(e.policy) }),
    // Whether the harness's logged headers say it's a side request, as the
    // proxy reads them (server.ts, prepare).
    ...(e.headers && { side: h?.side?.(e.headers) }) }))
  const logged = lines.filter((e) => e.event === 'compaction' && e.advanced && e.savedChars && e.time >= fromTime && e.time < until).length
  const records = state.replace(/\.json$/, '.summaries.json')
  const chain: Summary[] = existsSync(records) ? JSON.parse(readFileSync(records, 'utf8')).chain : []
  if (checks.on) for (const q of reqs) contentsFrozen(q.msgs), contentsFrozen(q.sent)
  return { reqs, broken, logged, h: h && 'name' in h ? h : undefined, thinking, chain, uses: usesOf(orig) }
}

// Claude Code runs each WebSearch as its own one-request conversation;
// those aren't sessions, so they're left out.
function isSearch({ reqs }: Conv): boolean {
  const c = reqs[0]?.msgs[0]?.content
  const text = typeof c === 'string' ? c : c?.find((b) => b.type === 'text')?.text
  return String(text ?? '').startsWith('Perform a web search for the query:')
}

// The records renumbered to the rebuilt messages' prompts, each matched by its
// prompt's hash after the previous one's: the client counts turns the proxy
// answered itself (`shaver` commands), which no logged request holds.
function renumbered(chain: readonly Summary[], msgs: readonly ApiMsg[]): Summary[] {
  const prompts = promptsOf(msgs)
  const out: Summary[] = []
  let from = 0
  for (const s of chain) {
    const k = prompts.findIndex((i, k) => k >= from && promptHash(msgs[i]) === s.prompt)
    if (k < 0) break
    out.push({ ...s, endsBefore: k + 1 })
    from = k + 1
  }
  return out
}

// Read and write prices relative to input (replay.ts and trim.ts, writeCost).
const rates = (m: Model, auto: boolean) => ({ read: m.price ? m.price.read / m.price.input : 0.1, write: m.price?.write ? m.price.write / m.price.input : auto ? 1 : 2 })

// Rows run over a conversation together, a request at a time: each request is
// one for the memos (memo.ts, newRequest), as in the proxy, so the rows share
// what's worked out of its blocks, and it's forgotten before the next.
function together(rows: Generator<void, Tally>[]): Tally[] {
  const out: (Tally | undefined)[] = rows.map(() => undefined)
  while (out.some((t) => !t)) {
    newRequest()
    rows.forEach((g, i) => {
      if (out[i]) return
      const r = g.next()
      if (r.done) out[i] = r.value
    })
  }
  return out as Tally[]
}
const run = (...args: Parameters<typeof steps>): Tally => together([steps(...args)])[0]

// One row's run over a conversation, yielding after each request.
// `asLogged`: each request under the policy it was logged with (every request
// has one; see `logged`), not POLICY's.
function* steps({ reqs, h, thinking, chain: all, uses }: Conv, horizon: (n: number, q: Req, since: number) => number, trace?: (n: number, q: Req, d?: Logged) => void, asLogged = false): Generator<void, Tally> {
  const conv = h?.conventions ?? NO_CONVENTIONS
  const marking = gridded.has(horizon)
  let applied: Clock = { requests: 0, turns: 0 }
  let sentRecords = 0
  let sentMerged = 0
  const entries = new Map<string, number>()
  const out: Tally = { cost: 0, trims: 0, costs: [], compactions: 0, ms: 0, tokens: [], compacted: [], rereads: 0, credited: 0 }
  // The uses and logged re-reads by the request they were decided on; each
  // result's requests standing whole here, once it was first taken; and those
  // fetched again, to the request they stand to.
  const usedAt = Map.groupBy(rereading ? uses.uses : [], (u) => u.at)
  const rereadAt = Map.groupBy(rereading ? uses.rereads : [], (r) => r.at)
  const stood = new Map<string, number>()
  const fetched = new Map<string, number>()
  let whole = new Set<string>()
  // After this horizon's own compaction: what it sends in place of the
  // messages before `from`, while the requests go on from `last`.
  let compacted: { prefix: ApiMsg[]; from: number; last: ApiMsg } | undefined
  // What Claude Code's compaction would keep, folded from the client's
  // messages; none for other harnesses.
  let fold: Keep | undefined
  for (const [n, real] of reqs.entries()) {
    yield
    if (h?.name === 'claude') fold = folded(fold, real.msgs, undefined, real.version)
    if (compacted && !(real.msgs.length > compacted.from && same(real.msgs[compacted.from - 1], compacted.last))) compacted = undefined
    const q: Req = compacted ? { ...real, msgs: [...compacted.prefix, ...real.msgs.slice(compacted.from)] } : real
    const t = Date.parse(q.time)
    const ttl = (q.model.ttl ?? 3600) * 1000
    for (const [p, at] of entries) if (t - at > ttl) entries.delete(p)
    const live = new Set(entries.keys())
    // As the proxy counts them: without a side request's ask, which isn't a
    // prompt the user typed (stats.ts, withoutSideRequest).
    const own = withoutSideRequest(q.msgs, q.side)
    const held = heldTo(applied, own)
    const clock = clockOf(own)
    const { rules, summaryAt, memoirAt, forcing } = asLogged ? real.policy! : given
    const chain = compacted || !summaryAt ? [] : validChain(renumbered(all.filter((r) => r.time <= q.time), q.msgs), q.msgs)
    let records = Math.min(sentRecords, chain.length)
    let merged = Math.min(sentMerged, records)
    const allMerged = mergedIn(chain, memoirAt)
    let keep = summarized(apply(q.msgs, rules, held, conv, thinking), q.msgs, chain.slice(0, records), merged)
    const reads = (m: ApiMsg[]) => {
      const ps = positionsOf(m, 's', thinking, counting(q.model, q.auto))
      return ps.slice(0, readThrough(ps, live, q.model.lookback) + 1).reduce((x, p) => x + p.size, 0)
    }
    const cold = (m: ApiMsg[]) => { const ps = positionsOf(marking ? everywhere(m) : m, 's', thinking, counting(q.model, q.auto)); return ps.some((p) => p.breakpoint) && readThrough(ps, live, q.model.lookback) < 0 }
    if ((records < chain.length || merged < allMerged) && cold(keep.msgs)) {
      records = chain.length
      merged = allMerged
      keep = summarized(apply(q.msgs, rules, held, conv, thinking), q.msgs, chain, merged)
    }
    sentRecords = records
    sentMerged = merged
    // The messages settled, and trimmed as far as this turn's requests take them, once for each set of records applied: with automatic caching every candidate's boundaries are found against them.
    const settled = new Map<string, ApiMsg[]>()
    const inTurn = new Map<string, ApiMsg[]>()
    const turnEndOf = (m: ApiMsg[]) => {
      const k = `${records} ${merged}`
      if (!inTurn.has(k)) inTurn.set(k, summarized(trimmedInTurn(q.msgs, rules, clock.turns, conv, thinking), q.msgs, chain.slice(0, records), merged).msgs)
      return settledEnd(m, inTurn.get(k)!, 's', thinking, q.markable, true)
    }
    const endOf = (m: ApiMsg[]) => {
      if (q.auto && !q.markable) return undefined
      const k = `${records} ${merged}`
      if (!settled.has(k)) settled.set(k, summarized(fullyTrimmed(q.msgs, rules, conv, thinking), q.msgs, chain.slice(0, records), merged).msgs)
      return settledEnd(m, settled.get(k)!, 's', thinking, q.markable)
    }
    const end = endOf(keep.msgs)
    const anchor = (m: ApiMsg[]) => (marking ? everywhere(placed(m)) : placed(m))
    const placed = (m: ApiMsg[]) => {
      // As prepare places them: with automatic caching, three explicit ones, at the last live entry (liveEnd), where the messages stop matching them settled, and where they stop matching them trimmed as far as this turn's requests take them.
      if (q.markable) return [liveEnd(m, live, 's', thinking, q.markable), endOf(m), turnEndOf(m)].reduce((x, e) => anchored(x, e, 's', thinking, true), m)
      if (q.auto) return m
      const x = anchored(m, end, 's', thinking)
      return reads(x) >= reads(m) ? x : m
    }
    let body = anchor(keep.msgs)
    const { ratio } = real
    // The prompt of `msgs` as this horizon would send it: the reported input,
    // less what it leaves out of the messages the proxy sent, converted.
    const tokensOf = (msgs: ApiMsg[]) => (real.inputTokens !== undefined ? real.inputTokens + ratio * (chars(msgs, thinking) - chars(real.sent, thinking)) : ratio * (chars(msgs, thinking) + real.base))
    const at = compactAt !== undefined ? Number(compactAt) : real.at !== undefined ? real.at : q.model.compaction?.at
    // The proxy's forced trim (server.ts, prepare): within the policy's
    // proximity of the client's compaction, everything due is sent trimmed and
    // every record applied, if that saves at least its least saving. Not on a
    // side request, the compaction among them, nor for a horizon that never
    // trims. Validating, the proxy's forced trims are applied, and each one it
    // or this makes is traced.
    // Its sizes are the proxy's own estimates, from what it had counted by then.
    let forced = false
    const near = forcing && at != null && horizon(n, q, 0) >= 0 && !isSideRequest(q.msgs, q.side) ? real.estimate(keep.msgs) : undefined
    if (near !== undefined) {
      const full = summarized(apply(q.msgs, rules, clock, conv, thinking), q.msgs, chain, allMerged)
      const saves = near - real.estimate(full.msgs)!
      const would = near >= at! - forcing!.proximity && saves >= forcing!.saves
      forced = trace ? real.forced : would
      if (trace && (would || real.forced)) trace(n, q, { advanced: would, forced: true, savedChars: Math.round(saves), rewriteChars: 0, extraChars: 0 })
      if (forced) {
        applied = clock
        sentRecords = records = chain.length
        sentMerged = merged = allMerged
        body = anchor(full.msgs)
        if (q.time >= fromTime && q.time < until) out.trims++
      }
    }
    // A horizon below 0 never trims; any other is 0 on a compaction.
    if (!forced && horizon(n, q, 0) >= 0 && (clock.requests > held.requests || clock.turns > held.turns)) {
      const next = summarized(apply(q.msgs, rules, clock, conv, thinking), q.msgs, chain.slice(0, records), merged)
      const d = decide(anchor(keep.msgs), anchor(next.msgs), live, 's', q.model, thinking, q.auto, isCompaction(q.msgs) ? 0 : horizon(n, q, clock.requests - held.requests))
      trace?.(n, q, { ...d, cacheState: d.cold ? 'cold' : 'warm' })
      // Validating, the trims applied are those the proxy made, so each decision
      // is judged on the state the proxy had.
      if (trace ? q.logged?.advanced : d.advanced) {
        body = anchor(next.msgs)
        applied = clock
        if (d.savedChars && q.time >= fromTime && q.time < until) out.trims++
      }
    }
    if (process.env.DEBUG_SENT && trace && q.time >= fromTime && q.time < until) {
      const norm = (m: ApiMsg) => { const x = strip(m); return JSON.stringify(typeof x.content === 'string' ? { ...x, content: [{ type: 'text', text: x.content }] } : x) }
      const i = q.sent.findIndex((m, j) => !body[j] || norm(m) !== norm(body[j]))
      if (i >= 0 || body.length !== q.sent.length) console.log('sent differs', n, q.time, 'at', i, 'of', q.sent.length, body.length, '\n  sent ', JSON.stringify(strip(q.sent[i] ?? {} as ApiMsg)).slice(0, 300), '\n  model', JSON.stringify(strip(body[i] ?? {} as ApiMsg)).slice(0, 300))
    }
    const pos = positionsOf(body, 's', thinking, counting(q.model, q.auto))
    const r = readThrough(pos, live, q.model.lookback)
    const last = pos.findLastIndex((p) => p.breakpoint)
    const { read, write } = rates(q.model, q.auto)
    const inWindow = q.time >= fromTime && q.time < until
    const tokens = tokensOf(body)
    if (inWindow) {
      const c = ratio * pos.reduce((x, p, i) => x + p.size * (i <= r ? read : i <= last ? write : 1), 0)
      out.cost += c
      out.costs.push(c)
      out.tokens.push(tokens)
    }
    if (rereading && !compacted) {
      const now = wholeIn(body)
      for (const id of whole) if (!now.has(id) && !stood.has(id)) stood.set(id, n - uses.results.get(id)!.at)
      whole = now
      const logged = usedAt.has(n) || rereadAt.has(n) ? wholeIn(real.sent) : undefined
      const output = q.model.price ? q.model.price.output / q.model.price.input : 5
      // One more request, reading this prompt, writing `chars` of a result
      // and `out` tokens of output.
      const request = (chars: number, out: number) => tokens * read + ratio * chars * write + out * output
      for (const id of usedAt.get(n)?.flatMap((u) => u.ids) ?? []) {
        if (now.has(id) || !logged!.has(id) || (fetched.get(id) ?? -1) >= n) continue
        fetched.set(id, n + (stood.get(id) ?? 1))
        if (!inWindow) continue
        const c = request(REREAD_SHARE * uses.results.get(id)!.chars, REREAD_OUTPUT)
        out.cost += c
        out.costs[out.costs.length - 1] += c
        out.rereads++
      }
      for (const x of rereadAt.get(n) ?? []) {
        if (!inWindow || logged!.has(x.of) || !now.has(x.of)) continue
        const chars = x.chars ?? uses.results.get(x.id)!.chars
        const c = x.alone ? request(chars, q.output ?? REREAD_OUTPUT) : ratio * chars * write
        out.cost -= c
        out.costs[out.costs.length - 1] -= c
        out.credited++
      }
    }
    for (const h of entriesOf(pos, r)) entries.set(h, t)
    // Past the client's limit, it compacts before the next request, unless
    // that one is its own compaction or doesn't go on from this one.
    const c = q.model.compaction
    const next = reqs[n + 1]
    if (!compacting || at == null || !c || !next || tokens <= at || isCompaction(q.msgs) || isCompaction(next.msgs) || !extend(next.msgs, real.msgs)) continue
    const tok = (m: ApiMsg) => JSON.stringify(strip(m)).length * ratio
    const filler = (tokens: number): ApiMsg => ({ role: 'user', content: [{ type: 'text', text: 'x'.repeat(Math.max(0, Math.round(tokens / ratio))) }] })
    const summary = filler(c.summarized ?? c.summary)
    // The same rules as src/cost.ts's keptOf, which has token totals only.
    let prefix: ApiMsg[]
    if (fold) {
      // Claude Code: what its compaction keeps, folded from the client's
      // messages (compact-keep.ts), as the proxy journals it: in one message
      // the summary, the context sent again and the files read again. The
      // last exchange it keeps whole is what the next request adds. With one
      // answer only, nothing is compacted.
      const kept = keptTokens(fold, ratio)
      if (kept === undefined) continue
      prefix = [filler((c.summarized ?? c.summary) + kept)]
    } else if (c.kept === 'prompts') {
      // The newest user messages, up to PROMPTS_KEPT tokens, then the summary.
      const kept: ApiMsg[] = []
      let size = 0
      for (const i of promptsOf(q.msgs).toReversed()) {
        if (size + tok(q.msgs[i]) > PROMPTS_KEPT) break
        size += tok(q.msgs[i])
        kept.unshift(strip(q.msgs[i]))
      }
      prefix = [...kept, summary]
    } else {
      // The summary, then the newest messages up to `kept` tokens from an
      // answer on, and at least the last round: an answer and what followed.
      // With one round only, nothing is compacted.
      let i = q.msgs.length
      for (let size = 0; i > 0 && size + tok(q.msgs[i - 1]) <= c.kept; i--) size += tok(q.msgs[i - 1])
      let from = q.msgs.findIndex((m, j) => j >= i && m.role === 'assistant')
      if (from < 0) from = q.msgs.findLastIndex((m) => m.role === 'assistant')
      if (from <= 1) continue
      prefix = [summary, ...q.msgs.slice(from).map(strip)]
    }
    // The compaction request reads the prompt as just sent, and writes the
    // summary.
    const now = new Set(entries.keys())
    const r2 = readThrough(pos, now, q.model.lookback)
    const output = q.model.price ? q.model.price.output / q.model.price.input : 5
    if (inWindow) {
      const cost = ratio * pos.reduce((x, p, i) => x + p.size * (i <= r2 ? read : 1), 0) + c.summary * output
      out.cost += cost
      out.costs[out.costs.length - 1] += cost
      out.compactions++
      out.ms += c.ms
      out.compacted.push(n)
    }
    compacted = { prefix, from: real.msgs.length, last: real.msgs.at(-1)! }
    applied = { requests: 0, turns: 0 }
    sentRecords = 0
    sentMerged = 0
  }
  return out
}

// Whether every request of a conversation names the policy it ran under. The
// state a policy leaves carries from request to request, so one missing
// leaves the whole conversation without a logged policy.
const policiesLogged = ({ reqs }: Conv) => reqs.length > 0 && reqs.every((q) => q.policy)

// With --validate, a check of the backtest itself, under each request's logged
// policy (POLICY doesn't apply): each request whose decision at its model's
// horizon and the logged one differ on, side by side, then how many differ.
// A conversation without its policies logged is skipped.
if (validate) {
  const f = (d?: Logged) => (d ? `${d.advanced ? 'TRIM' : 'keep'} ${d.cacheState} saved ${d.savedChars} rewrite ${d.rewriteChars} extra ${d.extraChars}` : '-')
  for (const dir of dirs) {
    const c = rebuild(dir)
    if (isSearch(c)) continue
    const { reqs } = c
    if (!policiesLogged(c)) {
      console.log(`${path.basename(dir)}: skipped, ${reqs.filter((q) => !q.policy).length} of ${reqs.length} requests have no logged policy`)
      continue
    }
    const sim = new Map<number, Logged>()
    const simForced = new Map<number, Logged>()
    run(c, modelHorizon, (n, _q, d) => (d!.forced ? simForced : sim).set(n, d!), true)
    let bad = 0, both = 0
    reqs.forEach((q, n) => {
      if (q.time < fromTime || q.time >= until) return
      // A forced trim, the proxy's or this one's: whether both made it.
      const sf = simForced.get(n)
      if (q.forced || sf) {
        both++
        if (q.forced === !!sf?.advanced) return
        bad++
        return console.log(`${n} ${q.time}\n  logged ${q.forced ? 'FORCED' : 'not forced'}\n  model  ${sf?.advanced ? 'FORCED' : 'not forced'} (saves ${sf?.savedChars} tokens)`)
      }
      if (!q.logged && !sim.get(n)?.savedChars) return
      both++
      const s = sim.get(n)
      if ((s?.advanced ?? false) === (q.logged?.advanced ?? false) && s?.savedChars === q.logged?.savedChars) return
      bad++
      console.log(`${n} ${q.time}\n  logged ${f(q.logged)}\n  model  ${f(s)}`)
    })
    console.log(`${path.basename(dir)}: ${bad} of ${both} decisions differ`)
  }
  process.exit(0)
}

// Totals by harness, then over all; `vsLogged`, over the conversations with
// their policies logged, those priced under them (`was`) and every horizon's.
// Each row's percentage is against the logged policy's where there is one,
// else against the model's horizon under POLICY.
type Sum = { cost: number; trims: number; compactions: number; ms: number; rereads: number; credited: number }
const sum = (): Sum => ({ cost: 0, trims: 0, compactions: 0, ms: 0, rereads: 0, credited: 0 })
const addTo = (s: Sum, b: Sum) => { s.cost += b.cost; s.trims += b.trims; s.compactions += b.compactions; s.ms += b.ms; s.rereads += b.rereads; s.credited += b.credited }
const totals = new Map<string, { convs: number; reqs: number; broken: number; logged: number; by: Sum[]; vsLogged: { convs: number; reqs: number; was: Sum; by: Sum[] } }>()
// Compactions and re-reads charged and credited, where a horizon has any.
const made = (b: Sum) => (b.compactions ? ` +${b.compactions}c` : '') + (b.rereads ? ` +${b.rereads}r` : '') + (b.credited ? ` -${b.credited}r` : '')
const pctOf = (x: number, base: number) => `${x >= base ? '+' : ''}${(((x - base) / (base || 1)) * 100).toFixed(1)}%`
const LOGGED = 'logged policy'
const row = (label: string, b: Sum, base?: number) => `  ${label.padEnd(20)} ${(b.cost / 1e6).toFixed(2)}M tokens at input price  ${base === undefined ? '        ' : pctOf(b.cost, base).padStart(7) + ' '}  trims ${b.trims}  compactions ${b.compactions} (${(b.ms / 60_000).toFixed(1)} min)${rereading ? `  re-reads +${b.rereads} -${b.credited}` : ''}`
for (const [k, dir] of dirs.entries()) {
  let got
  // A folder with no requests logged isn't a conversation.
  if (!existsSync(path.join(dir, 'step_events.jsonl'))) continue
  got = rebuild(dir)
  if (isSearch(got)) continue
  got.reqs = got.reqs.slice(0, first)
  const { reqs, broken, logged, h } = got
  const inWindow = reqs.filter((q) => q.time >= fromTime && q.time < until).length
  if (!inWindow) continue
  // As the proxy ran it, `was`: each request's logged policy, at its model's
  // horizon.
  const asRan = policiesLogged(got)
  const plain = HORIZONS.filter(([label]) => label !== BEST)
  const rows = together([...plain.map(([, f]) => steps(got, f)), ...(asRan ? [steps(got, modelHorizon, undefined, true)] : []), ...(bestHorizon ? GRID.map(([, f]) => steps(got, f)) : [])])
  const by = rows.slice(0, plain.length)
  const was = asRan ? rows[plain.length] : undefined
  if (bestHorizon) {
    const grid = rows.slice(plain.length + (asRan ? 1 : 0))
    const best = grid.reduce((b, t, i) => (t.cost < grid[b].cost ? i : b), 0)
    by.push(grid[best])
    won.set(GRID[best][0], (won.get(GRID[best][0]) ?? 0) + 1)
  }
  const base = was?.cost ?? by[1].cost
  const head = was ? `${LOGGED} ${(was.cost / 1e6).toFixed(2)}M ${was.trims}${made(was)} | ` : ''
  console.log(`${k + 1}/${dirs.length} ${path.basename(dir)} ${h?.name ?? 'unknown'} ${inWindow} req | ${head}${HORIZONS.map(([label], i) => `${label} ${i === 1 && !was ? `${(by[i].cost / 1e6).toFixed(2)}M` : pctOf(by[i].cost, base)} ${by[i].trims}${made(by[i])}`).join(' | ')}`)
  const each = (f: (b: Tally) => unknown) => Object.fromEntries([...(was ? [[LOGGED, f(was)]] : []), ...HORIZONS.map(([label], i) => [label, f(by[i])])])
  if (outFile) appendFileSync(outFile, JSON.stringify({ conv: path.basename(dir), harness: h?.name ?? 'unknown', costs: each((b) => b.costs), tokens: each((b) => b.tokens.map(Math.round)), compacted: each((b) => b.compacted) }) + '\n')
  for (const name of [h?.name ?? 'unknown', 'all']) {
    const t = totals.get(name) ?? { convs: 0, reqs: 0, broken: 0, logged: 0, by: HORIZONS.map(sum), vsLogged: { convs: 0, reqs: 0, was: sum(), by: HORIZONS.map(sum) } }
    t.convs++; t.reqs += inWindow; t.broken += broken; t.logged += logged
    by.forEach((b, i) => addTo(t.by[i], b))
    if (was) {
      t.vsLogged.convs++; t.vsLogged.reqs += inWindow
      addTo(t.vsLogged.was, was)
      by.forEach((b, i) => addTo(t.vsLogged.by[i], b))
    }
    totals.set(name, t)
  }
}
for (const [name, t] of totals) {
  console.log(`\n${name}: ${t.convs} conversations, ${t.reqs} requests (rebuild breaks ${t.broken}), ${t.logged} trims logged`)
  HORIZONS.forEach(([label], i) => console.log(row(label, t.by[i], i === 1 ? undefined : t.by[1].cost)))
  const v = t.vsLogged
  if (!v.convs) continue
  console.log(`  against the ${LOGGED}, over the ${v.convs === 1 ? 'conversation' : `${v.convs} conversations`} (${v.reqs} requests) with every request's policy logged:`)
  console.log(row(LOGGED, v.was))
  HORIZONS.forEach(([label], i) => console.log(row(label, v.by[i], v.was.cost)))
}
if (bestHorizon) console.log(`\n${BEST}, the horizons that won: ${[...won].sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l} ${n}`).join(', ')}`)
if (checks.on) console.log('\n' + report().join('\n'))
