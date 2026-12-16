// `shaver info` from the conversation's journal alone, with no logs. After each
// answered request the proxy counts its messages' tokens (observe) as
// scripts/defs.py's part_tokens does from the logs, and keeps only what the
// next request and the stats need: the latest request's messages, and their
// counts. render prints them in three sections: the base, the conversation
// before the frontier, and the frontier.
//
// Taken in order, a request's reported count less what its messages and defs
// already counted is what its new ones cost together. A new reply costs the
// output count of the request that answered with it; the other new ones share
// what is left by bytes. Each is counted under its key: a message's (as JSON
// without breakpoints, keyOf), or the defs', the system blocks and tools sent
// in full together. A tool a tool search loads
// counts with the message that loads it, since the API expands each reference
// into the tool's definition whether or not the tool is deferred. A reply's
// thinking counts until the API reports it dropped (binding.ts, droppedAt), as
// it does where a trim before it unbinds it and the request asks for that;
// then the reply is counted again, at its bytes less the thinking. Before
// 2026-11-18 a trim before a reply was taken to unbind its thinking, reported
// or not, though Opus 5.5 bills it then, and a reply sent first after the trim
// that unbound it kept its thinking.

import { hash, isCompactionItem, isNote, kinds as kindsOf, preambleEnd, sections as sectionsOf } from './log.ts'
import { checked, checks, perRequest } from './memo.ts'
import { CATEGORIES, firstLine, notesOfBlock } from './notes.ts'
import { blocks, CLAUDE_CODE, isPrompt, type ApiMsg, type Block, type Conventions } from './items.ts'
import type { Cost } from './cost.ts'
import type { Kept } from './compact-keep.ts'
import { loaded as alwaysLoaded } from './defer.ts'
import { known, modelOf, type Entry, type Layer } from './models.ts'

export type Tool = { type?: string; name?: string; defer_loading?: boolean }

// A request as it was sent, as observe needs it.
export type Sent = {
  time: string
  model: string
  provider?: string
  // The prompts among its messages (items.ts, isPrompt).
  turns: number
  messages: Array<{ key: string; bytes: number; kinds: Record<string, number>; lineage?: string; role: string; thinking: number; born?: string }>
  // `sections` is the system prompt's bytes by section, when the protocol's
  // conventions cut it (Conventions.promptHeadings); `deferred` is the bytes of
  // the tool definitions the proxy deferred (defer.ts) and `skills` those it
  // took off the skill list (skills.ts), which the base would hold without it.
  // Before 2026-10-21 `deferred` held both. `shaves` hashes the tool and
  // skill rules it was sent with; none before 2026-10-29. `toolsAlways` is the
  // bytes of the tools sent in full that the harness always keeps loaded
  // (Harness.alwaysLoaded), which no rule defers or drops; none with no
  // harness known, or before 2026-11-03. `loaded` is the bytes of the tools
  // the proxy deferred that the client's messages load by tool_reference
  // (loadedOf), once a reference: the API expands each into the conversation,
  // which without the proxy would not hold it, the base holding it already
  // (cost.ts, clientRest); none before 2026-12-16.
  defs: { key: string; systemPrompt: number; tools: number; toolsAlways?: number; sections?: Record<string, number>; deferred?: number; skills?: number; loaded?: number; shaves?: { tools: string; skills: string } }
  ends: { tools: number; reasoning: number }
  // Whether the proxy advanced its trim on this request.
  advanced: boolean
  // The seconds its breakpoints asked the cache to keep it (trim.ts, markedTtl).
  ttl?: number
  // Where its client compacts, in prompt tokens, as autocompact.ts works it
  // out; null where it won't. None where that can't be said (models.ts's
  // figure stands) or before 2026-11-06.
  compactAt?: number | null
  // Claude Code's ENABLE_TOOL_SEARCH as the user had it when launched, ''
  // where unset (launch-vals.ts); none where not started by the launcher, or
  // before 2026-11-25.
  toolSearchEnv?: string
  // The model's entry it was priced and cached on, merged from the model files
  // (models.ts, resolve), and the layer of each field not from stock; none
  // before 2026-12-01.
  modelEntry?: Entry
  modelLayers?: Record<string, Layer>
  // The context window its client works from, and whether that is guessed
  // from the model (autocompact.ts); none before 2026-11-06.
  window?: number
  windowGuessed?: boolean
  // Whether it is a side request on the conversation, as Claude Code's prompt
  // suggestion (isSideRequest); named for that, the first one known.
  suggestion?: boolean
  // Whether it is the client's compaction request (isCompaction); none before
  // 2026-11-19.
  compaction?: boolean
  // Whether the client compacted its conversation since the request before
  // (compactedSince). What it keeps, the base, the user's messages and a
  // summary, is nothing the policy trims, so all the trims took out is gone.
  compacted?: boolean
  // The keys of the messages the request before sent that the records it adds
  // replace (summary.ts, coveredBy); none before 2026-10-27.
  covers?: string[]
  // The first lines of the notes after the preamble under no heading
  // (notes.ts), which `shaver info` lists; none before 2026-11-03.
  unrecognized?: string[]
  // What the client's compaction would keep of its own messages, folded
  // (compact-keep.ts); Claude Code's only, none before 2026-11-18.
  keep?: Kept
  // The ID of the newest tool call in its messages as received; none before
  // 2026-11-20.
  lastCall?: string
  // The conversation in another session that this one goes on from
  // (journal.ts, LastCalls), found on its first request; none before
  // 2026-11-20.
  from?: string
}

export type Stats = {
  first: string
  requests: number
  turns: number
  time: string
  model: string
  provider?: string
  // The latest request's Sent.ttl; none before 2026-10-22.
  ttl?: number
  // The latest request's Sent.compactAt, toolSearchEnv, modelEntry,
  // modelLayers, window and windowGuessed.
  compactAt?: number | null
  toolSearchEnv?: string
  modelEntry?: Entry
  modelLayers?: Record<string, Layer>
  window?: number
  windowGuessed?: boolean
  // Whether the latest request was a prompt suggestion, which counts as no
  // request or turn; none before 2026-10-23, when suggestions weren't journaled.
  suggestion?: boolean
  // Whether the latest request was the client's compaction (Sent.compaction).
  compaction?: boolean
  // Whether the client compacted before the latest request (Sent.compacted).
  compacted?: boolean
  // The latest request's Sent.covers.
  covers?: string[]
  // The latest request's Sent.unrecognized.
  unrecognized?: string[]
  // The latest request's Sent.keep.
  keep?: Kept
  // The latest request's Sent.lastCall.
  lastCall?: string
  // The first request's Sent.from.
  from?: string
  inputTokens: number
  // What the proxy's trims have taken out of the request, in all.
  removedTokens: number
  // Each message's latest count, and the defs', by key.
  tokens: Record<string, number>
  // Counted replies' thinking, in bytes, until the API reports it dropped.
  bound: Record<string, number>
  // The output count of each answered request, by its last message's key,
  // until the reply it answered with shows up.
  answers: Record<string, number>
  // The thinking tokens the API reported in an output count: keyed like
  // answers until its reply shows up, then by the reply, kept while its
  // thinking is in bound.
  thinking: Record<string, number>
  // When each message, and each lineage, first appeared.
  seen: Record<string, string>
  // Each message's bytes by kind, and its tokens by kind where the API counted
  // them (protocol.ts, Counted). Journals before 2026-11-07 call it `parts`
  // (journal.ts).
  messages: Array<{ key: string; kinds: Record<string, number>; counted?: Record<string, number>; lineage?: string }>
  defs: Sent['defs']
  ends: Sent['ends']
}

// A message as JSON without breakpoints. Claude Code sends a lone text block
// carrying one as an array, and as a string once the breakpoint moves on, so
// that becomes the string. A message's key. It's kept on the message, as one
// is keyed many times a request, while its role and content are the ones it
// was keyed with (skills.ts and defer.ts give a message new content), for a
// request only (memo.ts, newRequest).
let keyed = new WeakMap<ApiMsg, { role: string; content: unknown; key: string }>()
perRequest.push(() => (keyed = new WeakMap()))
export function keyOf(m: ApiMsg): string {
  const k = keyed.get(m)
  const hit = k !== undefined && k.role === m.role && k.content === m.content
  const key = hit ? k.key : keyFor(m)
  if (!hit) keyed.set(m, { role: m.role, content: m.content, key })
  return checks.on ? checked('key', m, '', hit, key, () => keyFor(m), () => key) : key
}

function keyFor(m: ApiMsg): string {
  let c: unknown = m.content
  if (Array.isArray(c)) {
    const bs = c.map(({ cache_control, ...b }: Block) => b)
    c = bs.length === 1 && bs[0].type === 'text' && Object.keys(bs[0]).length === 2 ? bs[0].text : bs
  }
  return hash(JSON.stringify([m.role, c]))
}

// When a message was first sent, by the stats so far.
export function bornOf(s: Stats | undefined, m: ApiMsg): string | undefined {
  const { lineage } = kindsOf(JSON.stringify(m), m)
  return (lineage && s?.seen['lineage:' + lineage]) || s?.seen[keyOf(m)]
}

// When the messages from `from` on were first sent: the first of them with a
// date. One sent trimmed and with no lineage (an assistant message with its
// thinking taken out) has none under its own key.
export function bornFrom(s: Stats | undefined, msgs: readonly ApiMsg[], from: number): string | undefined {
  for (let i = from; i < msgs.length; i++) {
    const born = bornOf(s, msgs[i])
    if (born) return born
  }
}

// The tools a message's tool results load by tool_reference.
function referenced(m: ApiMsg): string[] {
  const out: string[] = []
  for (const b of blocks(m))
    if (b.type === 'tool_result' && Array.isArray(b.content))
      for (const c of b.content as Block[]) if (c.type === 'tool_reference') out.push(String(c.tool_name))
  return out
}

// The bytes of the tools in `sizes`, by name, that the messages load by
// tool_reference, once a reference.
export const loadedOf = (msgs: readonly ApiMsg[], sizes: ReadonlyMap<string, number>): number =>
  msgs.reduce((n, m) => n + referenced(m).reduce((k, t) => k + (sizes.get(t) ?? 0), 0), 0)

export function describe(body: { model: string; provider?: string; messages: ApiMsg[]; system?: unknown; tools?: Tool[] }, ends: Sent['ends'], time: string, advanced = false, conv: Conventions = CLAUDE_CODE, always?: readonly string[]): Sent {
  const msgs = body.messages
  const responded = preambleEnd(msgs)
  const tools = body.tools ?? []
  const size = new Map(tools.map((t) => [t.name, JSON.stringify(t).length]))
  const messages = msgs.map((m, i) => {
    const json = JSON.stringify(m)
    const k = kindsOf(json, m, responded < 0 || i < responded)
    const thinking = m.role === 'assistant' ? blocks(m).filter((b) => b.type === 'thinking' || b.type === 'redacted_thinking') : []
    const loaded = referenced(m).reduce((n, t) => n + (size.get(t) ?? 0), 0)
    const kinds = loaded ? { ...k.kinds, toolsLoaded: loaded } : k.kinds
    return { key: keyOf(m), bytes: json.length + loaded, kinds, lineage: k.lineage, role: m.role, thinking: thinking.length ? JSON.stringify(thinking).length : 0 }
  })
  const system: unknown[] = typeof body.system === 'string' ? [{ type: 'text', text: body.system }] : Array.isArray(body.system) ? body.system : []
  const inFull = tools.filter((t) => !t.defer_loading)
  const full = inFull.map((t) => JSON.stringify(t))
  const sys = system.map((s) => JSON.stringify(s))
  const sections: Record<string, number> = {}
  if (conv.promptHeadings.length)
    for (const b of system as Block[])
      for (const [s, n] of b.type === 'text' ? sectionsOf(b, conv.promptHeadings) : [['system', JSON.stringify(b).length] as [string, number]]) {
        const name = s === 'system' ? 'system-prompt' : s.slice('system:'.length)
        sections[name] = (sections[name] ?? 0) + n
      }
  const unrecognized = [...new Set(msgs.flatMap((m, i) => (responded >= 0 && i >= responded ? blocks(m).filter((b) => isNote(b, m)).flatMap(notesOfBlock) : []).filter((n) => n.category === 'unrecognized').map(firstLine)))]
  return {
    time,
    model: body.model,
    ...(body.provider && { provider: body.provider }),
    turns: msgs.filter(isPrompt).length,
    messages,
    defs: { key: 'defs:' + hash([...sys, '', ...full].map(hash).join()), systemPrompt: sys.reduce((n, s) => n + s.length, 0), tools: full.reduce((n, s) => n + s.length, 0), ...(always && { toolsAlways: inFull.reduce((n, t, i) => n + (alwaysLoaded(t, always) ? full[i].length : 0), 0) }), ...(Object.keys(sections).length && { sections }) },
    ends,
    advanced,
    ...(unrecognized.length && { unrecognized }),
  }
}

// The tokens `variant` holds, a base like `base` with its tools or skill list
// changed (server.ts, optimize), from the journal's counts: a message or defs
// as `s` counted them take that count, and one changed from `base`'s the count
// of the one it replaces, at its bytes' share. Undefined if `s` lacks a count
// of `base`'s defs or one of its messages.
export function tokensOf(s: Stats, base: Sent, variant: Sent): number | undefined {
  if ([base.defs.key, ...base.messages.map((p) => p.key)].some((k) => s.tokens[k] === undefined)) return undefined
  const counted = (key: string, bytes: number, was: string, wasBytes: number) => s.tokens[key] ?? (s.tokens[was] * bytes) / wasBytes
  const size = (d: Sent['defs']) => d.systemPrompt + d.tools
  return counted(variant.defs.key, size(variant.defs), base.defs.key, size(base.defs)) + variant.messages.reduce((n, p, i) => n + counted(p.key, p.bytes, base.messages[i].key, base.messages[i].bytes), 0)
}

// How Claude Code's side requests that copy the conversation open the ask they
// add (its prompt suggestion, its recap for a user coming back), for a request
// whose headers don't say what kind it is.
const SIDE_ASKS = ['[SUGGESTION MODE:', 'The user stepped away and is coming back.']

// Claude Code's compaction ask: a text block of the last message, after any
// tool results, or after the prompt it was sent with. Its wording changes
// between versions, but each logged one opens with this line, asks for a
// <summary> block and says it is a compaction ("after compaction", "being
// compacted"); the opening line alone says nothing of compaction.
const COMPACTION_OPENS = 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.'
const isCompactionAsk = (text: string) =>
  text.startsWith(COMPACTION_OPENS) && text.includes('<summary>') && /compact/i.test(text)

// Whether a request is the harness's compaction: the conversation so far and
// an ask to summarize it, whose answer replaces the conversation, so no later
// request sends what it sends. The headers say so where they can (`says`,
// harness.ts); otherwise the ask's wording does.
export function isCompaction(msgs: readonly ApiMsg[], says?: boolean): boolean {
  if (says !== undefined) return says
  const last = msgs.at(-1)
  return last?.role === 'user' && blocks(last).some((b) => b.type === 'text' && isCompactionAsk(String(b.text)))
}

// Whether a request is a side request on the conversation: the conversation so
// far and a last message with an ask of the harness's own, as Claude Code's
// prompt suggestion, its recap and its compaction, or Codex's compaction. The
// harness's headers say so where they can (`side`, harness.ts); otherwise the
// ask's opening words do. Its cost and any trim it makes count, but not it as
// a request or its message as a turn the user took.
export function isSideRequest(msgs: readonly ApiMsg[], side?: boolean): boolean {
  if (side !== undefined) return side
  const last = msgs.at(-1)
  if (last?.role !== 'user') return false
  const text = typeof last.content === 'string' ? last.content : last.content.find((b) => b.type === 'text')?.text ?? ''
  return SIDE_ASKS.some((ask) => text.startsWith(ask)) || isCompaction(msgs)
}

// The messages but a side request's ask, which is not a prompt the user typed,
// so does not end the turn before it: the agent may yet go on, as on a
// background task's notice. The next prompt ends it.
export function withoutSideRequest(msgs: ApiMsg[], side?: boolean): ApiMsg[] {
  const last = msgs.at(-1)
  return last && isSideRequest(msgs, side) && isPrompt(last) ? msgs.slice(0, -1) : msgs
}

// Whether the client compacted since the latest request: that request was its
// compaction, or a message sent now holds a compaction item (log.ts) not among
// that request's, as after Codex's /responses/compact, which is journaled
// bare, not as a request. Not that the last message before is gone, which
// also follows a response that failed partway (harness.ts, Codex). Keys are
// of the messages as sent, and the proxy never rewrites a compaction item, so
// a trim can't make an old one look new. A compaction cancelled after its
// request was answered still counts.
export function compactedSince(prev: Stats | undefined, sent: readonly ApiMsg[]): boolean {
  if (!prev) return false
  const before = new Set(prev.messages.map((p) => p.key))
  return !!prev.compaction || sent.some((m) => blocks(m).some(isCompactionItem) && !before.has(keyOf(m)))
}

// Moves the bytes of the skills the proxy shortened (skills.ts) from the
// skill list's section to `skills-shaved`: in the preamble message holding it,
// as Claude Code's always is and Codex's after a compaction, else in the
// system's sections, as Codex's is before one. Claude Code's system has a
// `skills` section of its own, its instructions for them, not the list.
export function splitShaved(r: Sent, bytes: number): void {
  const move = (from: Record<string, number>, k: string, to: string) => {
    const n = Math.min(bytes, from[k])
    from[k] -= n
    from[to] = (from[to] ?? 0) + n
  }
  const p = r.messages.find((p) => p.kinds['system:skills'])
  if (p) move(p.kinds, 'system:skills', 'system:skills-shaved')
  else if (r.defs.sections?.skills) move(r.defs.sections, 'skills', 'skills-shaved')
}

// A message's counted tokens split as its bytes are: the API's counts by kind
// come from the message again (responses.ts), so know nothing of
// splitShaved's.
function splitCounted(kinds: Record<string, number>, counted: Record<string, number>): Record<string, number> {
  const t = kinds['system:skills-shaved']
  if (!t || !counted['system:skills']) return counted
  const n = (counted['system:skills'] * t) / (t + (kinds['system:skills'] ?? 0))
  return { ...counted, 'system:skills': counted['system:skills'] - n, 'system:skills-shaved': n }
}

// The stats once a request is answered with these counts. Where the API
// counted messages itself (protocol.ts, Counted), they take its counts, and only
// the rest are estimated, from what is left. `dropped` is the indexes of the
// messages whose thinking the API reports dropped, and `thinkingTokens` the
// thinking part of the output count, where the API reports it.
export function observe(prev: Stats | undefined, r: Sent, inputTokens: number, outputTokens: number, apiCounts?: { defs?: number; messages: Array<number | undefined>; kinds?: Array<Record<string, number> | undefined> }, dropped: readonly number[] = [], thinkingTokens?: number): Stats {
  const known = { ...prev?.tokens }
  const bound = { ...prev?.bound }
  const answers = { ...prev?.answers }
  // Empty in stats from before 2026-11-18, which have no thinking.
  const thinking = { ...prev?.thinking }
  const keys = r.messages.map((p) => p.key)
  const sizes: Record<string, number> = {}
  const count: Record<string, number> = {}
  for (const p of r.messages) {
    sizes[p.key] = p.bytes
    count[p.key] = (count[p.key] ?? 0) + 1
  }
  sizes[r.defs.key] = r.defs.systemPrompt + r.defs.tools
  const exact = new Map<string, number>()
  if (apiCounts?.defs !== undefined) exact.set(r.defs.key, apiCounts.defs)
  apiCounts?.messages.forEach((n, i) => n !== undefined && exact.set(keys[i], n))
  for (const [k, n] of exact) {
    known[k] = n
    delete bound[k]
    delete thinking[k]
  }
  const isNew = new Set(Object.keys(sizes).filter((k) => !(k in known)))
  // Messages with thinking the API dropped: one counted before loses its
  // thinking tokens where they were reported, and is otherwise counted again;
  // one new shares what is left, unless its reply's count says it below.
  // Either shares at its bytes less the thinking.
  const lost = new Set(dropped.map((i) => keys[i]).filter((k) => k !== undefined))
  for (const k of lost)
    if (isNew.has(k)) sizes[k] -= r.messages[keys.indexOf(k)].thinking
    else if (k in bound) {
      if (k in thinking) known[k] = Math.max(0, known[k] - thinking[k])
      else {
        isNew.add(k)
        sizes[k] -= bound[k]
      }
      delete bound[k]
      delete thinking[k]
    }
  const replies: string[] = []
  let left = inputTokens - Object.keys(sizes).filter((k) => !isNew.has(k)).reduce((n, k) => n + known[k] * (count[k] ?? 1), 0)
  r.messages.forEach((p, i) => {
    if (exact.has(p.key) && p.role === 'assistant' && i) {
      delete answers[keys[i - 1]]
      delete thinking[keys[i - 1]]
    }
    // A reply first sent with its thinking trimmed off costs less than its
    // output, which counted the thinking; one whose thinking was dropped, its
    // output less the thinking: as reported, or else as only its bytes tell.
    if (!isNew.has(p.key) || p.role !== 'assistant' || !i || i < r.ends.reasoning) return
    const out = answers[keys[i - 1]]
    if (!out) return
    const thought = thinking[keys[i - 1]]
    delete answers[keys[i - 1]]
    delete thinking[keys[i - 1]]
    if (lost.has(p.key) && thought === undefined) return
    known[p.key] = lost.has(p.key) ? Math.max(0, out - thought!) : out
    left -= known[p.key] * count[p.key]
    if (p.thinking > 2 && !lost.has(p.key)) {
      bound[p.key] = p.thinking
      if (thought !== undefined) thinking[p.key] = thought
    }
    isNew.delete(p.key)
    replies.push(p.key)
  })
  // An output count can be a few tens of tokens over the reply's input cost;
  // the replies give back what would leave the other new ones below zero.
  const counted = replies.reduce((n, k) => n + known[k] * count[k], 0)
  if (left < 0 && counted) {
    for (const k of replies) known[k] *= Math.max(0, counted + left) / counted
    left = 0
  }
  const rest = [...isNew].reduce((n, k) => n + sizes[k] * (count[k] ?? 1), 0)
  for (const k of isNew) known[k] = (left * sizes[k]) / rest
  if (outputTokens) answers[keys[keys.length - 1]] = outputTokens
  if (outputTokens && thinkingTokens !== undefined) thinking[keys[keys.length - 1]] = thinkingTokens

  // An advance takes out what the previous request's messages cost less what
  // they cost now: the messages through the last one it also sent, counting
  // repeats, since Claude Code sends the same reminder again. What follows
  // that is the turn's new messages. A suggestion's last message, which
  // nothing sends again, is left out. A compaction leaves nothing taken out.
  let removedTokens = r.compacted ? 0 : prev?.removedTokens ?? 0
  const was = prev?.suggestion ? prev.messages.slice(0, -1) : prev?.messages ?? []
  if (prev && r.advanced && !r.compacted) removedTokens += was.reduce((n, p) => n + (prev.tokens[p.key] ?? 0), 0) - r.messages.slice(0, keptOf(was, r.messages)).reduce((n, p) => n + known[p.key], 0)

  const seen = { ...prev?.seen }
  for (const p of r.messages) {
    seen[p.key] ??= p.born ?? r.time
    if (p.lineage) seen['lineage:' + p.lineage] ??= r.time
  }
  const requests = (prev?.requests ?? 0) + (r.suggestion ? 0 : 1)
  return {
    first: prev?.first ?? r.time,
    requests,
    turns: r.suggestion ? prev?.turns ?? 0 : r.turns,
    time: r.time,
    model: r.model,
    ...(r.provider && { provider: r.provider }),
    ...(r.ttl && { ttl: r.ttl }),
    ...(r.compactAt !== undefined && { compactAt: r.compactAt }),
    ...(r.toolSearchEnv !== undefined && { toolSearchEnv: r.toolSearchEnv }),
    ...(r.modelEntry && { modelEntry: r.modelEntry }),
    ...(r.modelLayers && Object.keys(r.modelLayers).length && { modelLayers: r.modelLayers }),
    ...(r.window && { window: r.window }),
    ...(r.windowGuessed && { windowGuessed: true }),
    suggestion: !!r.suggestion,
    ...(r.compaction && { compaction: true }),
    ...(r.compacted && { compacted: true }),
    ...(r.covers && { covers: r.covers }),
    ...(r.unrecognized && { unrecognized: r.unrecognized }),
    ...(r.keep && { keep: r.keep }),
    ...(r.lastCall && { lastCall: r.lastCall }),
    ...((prev ? prev.from : r.from) && { from: prev ? prev.from : r.from }),
    inputTokens,
    removedTokens,
    tokens: known,
    bound,
    answers,
    thinking,
    seen,
    messages: r.messages.map((p, i) => ({ key: p.key, kinds: p.kinds, ...(apiCounts?.kinds?.[i] && { counted: rounded(splitCounted(p.kinds, apiCounts.kinds[i])) }), ...(p.lineage ? { lineage: p.lineage } : {}) })),
    defs: r.defs,
    ends: r.ends,
  }
}

const rounded = (r: Record<string, number>) => Object.fromEntries(Object.entries(r).map(([k, n]) => [k, Math.round(n)]))

// How many of a request's messages it kept from the request before: those
// through the last one it also sent, counting repeats, since Claude Code
// sends the same reminder again.
function keptOf(prev: ReadonlyArray<{ key: string }>, messages: ReadonlyArray<{ key: string }>): number {
  const left: Record<string, number> = {}
  for (const p of prev) left[p.key] = (left[p.key] ?? 0) + 1
  let end = 0
  messages.forEach((p, i) => {
    if (left[p.key]) [left[p.key], end] = [left[p.key] - 1, i + 1]
  })
  return end
}

// BACKCOMPAT(2026-11-22)
//   Before: stats named a skill's body `toolResultsSkill` and notes about
//   files `harness:tool`.
//   Shim: sharesOf reads them under today's names.
//   Remove when: stats from before 2026-11-22 are no longer read.
const OLD_KINDS: Record<string, string> = { toolResultsSkill: 'toolResults:skill', 'harness:tool': 'harness:file_note' }

// A message's tokens by kind: by the API's count of each kind where it counted
// them, else its count split by bytes.
function sharesOf(p: Stats['messages'][number], tokens: Record<string, number>): Array<[string, number]> {
  const by = p.counted ?? p.kinds
  const total = Object.values(by).reduce((a, b) => a + b, 0)
  return Object.entries(by).map(([k, n]) => [OLD_KINDS[k] ?? k, total ? ((tokens[p.key] ?? 0) * n) / total : 0])
}

// The types of trim a saving is told by: the base's shaves (cost.ts), its
// tools deferred or dropped and its skills trimmed, and in
// the conversation each kind's (log.ts, kinds), with `other` for the rest.
// The summaries' type holds the records and memoir, and the messages records
// replace (Sent.covers), so its saving is net of what carrying them costs.
export const BASE = ['tools-shaved', 'skills-shaved']
export const SUMMARIES = 'summary+memoir'
const TYPES: Record<string, string> = { toolCalls: 'tools', toolCallsStubbed: 'tools', toolResults: 'tools', toolResultsStubbed: 'tools', 'toolResults:skill': 'tools', toolsLoaded: 'tools', reasoning: 'reasoning', user: 'messages', assistant: 'messages', harness: 'messages', ...Object.fromEntries(CATEGORIES.map((c) => ['harness:' + c, 'messages'])), summary: SUMMARIES, memoir: SUMMARIES }

// What a request took out of the conversation, by type of trim: what
// removedTokens added, a kind at a time. Given the stats before, as cost.ts
// keeps them, and after.
export function removedByType(prev: Stats, s: Stats): Record<string, number> {
  const out: Record<string, number> = {}
  const add = (k: string, n: number) => (out[TYPES[k] ?? 'other'] = (out[TYPES[k] ?? 'other'] ?? 0) + n)
  // Counted with repeats, as keptOf counts them.
  const covered: Record<string, number> = {}
  for (const k of s.covers ?? []) covered[k] = (covered[k] ?? 0) + 1
  for (const p of prev.messages) {
    const replaced = covered[p.key] > 0 && covered[p.key]--
    for (const [k, n] of sharesOf(p, prev.tokens)) add(replaced ? 'summary' : k, n)
  }
  for (const p of s.messages.slice(0, keptOf(prev.messages, s.messages))) for (const [k, n] of sharesOf(p, s.tokens)) add(k, -n)
  return out
}

// The base's tokens: the system blocks and tools, and the system messages.
export function baseOf(s: Stats): number {
  let n = s.tokens[s.defs.key] ?? 0
  for (const p of s.messages) for (const [kind, share] of sharesOf(p, s.tokens)) if (kind === 'system' || kind.startsWith('system:')) n += share
  return n
}

// The user's messages' tokens.
export const promptsOf = (s: Stats): number => s.messages.reduce((n, p) => n + sharesOf(p, s.tokens).reduce((m, [kind, share]) => m + (kind === 'user' ? share : 0), 0), 0)

// The kinds the frontier holds back, each with the frontier that trims it.
const FRONTIER: Record<string, 'tools' | 'reasoning'> = { reasoning: 'reasoning', toolCalls: 'tools', toolResults: 'tools' }
const inFrontier = (kind: string, i: number, ends: Sent['ends']) => kind in FRONTIER && i >= ends[FRONTIER[kind]]

// Each message's tokens of the user's and the assistant's text: its count's share
// of those two kinds, which the frontier never holds.
export function textTokens(s: Sent, tokens: Record<string, number>): number[] {
  return s.messages.map((p) => {
    const bytes = Object.values(p.kinds).reduce((a, b) => a + b, 0)
    return bytes && ((tokens[p.key] ?? 0) * ((p.kinds.user ?? 0) + (p.kinds.assistant ?? 0))) / bytes
  })
}
const LABELS: Record<string, string> = { harness: 'system-message', ...Object.fromEntries(CATEGORIES.map((c) => ['harness:' + c, 'sysmsg-' + { latest: 'save-latest', forever: 'save-forever', file_note: 'file-note', task_output: 'task-output', conversation: 'like-conv', unrecognized: 'unrecognized' }[c]])) }
const REST_TYPES = ['toolsLoaded', 'user', 'harness', ...CATEGORIES.map((c) => 'harness:' + c), 'assistant', 'toolCalls', 'toolCallsStubbed', 'toolResults', 'toolResultsStubbed', 'toolResults:skill', 'reasoning', 'memoir', 'summary', 'other']

// A kind as the output shows it: renamed, if at all, then hyphen-cased.
const label = (k: string) => LABELS[k] ?? k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())
const byLabel = (a: string, b: string) => (label(a) < label(b) ? -1 : label(a) > label(b) ? 1 : 0)

// A local calendar day, as days since the epoch.
function day(iso: string): number {
  const d = new Date(iso)
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000
}

// A timestamp as local date, time and zone, like 2026-10-10 14:21 PDT.
function localTime(iso: string): string {
  const d = new Date(iso)
  const p = (n: number) => String(n).padStart(2, '0')
  const zone = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(d).find((x) => x.type === 'timeZoneName')?.value ?? ''
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} ${zone}`
}

// The time between two timestamps, like 1d 3h 5m, leaving out leading zero
// units: 17h 0m, 42m.
function span(start: string, end: string): string {
  const minutes = Math.floor((Date.parse(end) - Date.parse(start)) / 60000)
  const units: Array<[number, string]> = [[Math.floor(minutes / 1440), 'd'], [Math.floor(minutes / 60) % 24, 'h'], [minutes % 60, 'm']]
  while (units.length > 1 && !units[0][0]) units.shift()
  return units.map(([n, u]) => `${n}${u}`).join(' ')
}

const percent = (v: number, total: number) => (total ? Math.floor((v / total) * 100 + 0.5) : 0)

function line(name: string, value: number, total: number, width = 22): string {
  return `${name.padEnd(width)}${Math.round(value).toLocaleString('en-US').padStart(12)}  (${String(percent(value, total)).padStart(2)}%)`
}

const head = (name: string, value: number, total: number) => line('  ' + name, value, total)
const row = (name: string, value: number, total: number, indent = 0) => '    ' + line(' '.repeat(indent) + name, value, total)

// Without the shaver, what it is now, and what the shaver saved, with the
// numbers lined up.
function difference(heading: string, without: number, now: number, show: (v: number) => string, labels: [string, string, string]): string[] {
  const [w, n, d] = [without, now, without - now].map(show)
  const width = Math.max(w.length, n.length, d.length)
  return ['  ' + heading, `    ${w.padStart(width)} ${labels[0]}`, `    ${n.padStart(width)} ${labels[1]}`, `    ${d.padStart(width)} ${labels[2]} (${percent(without - now, without)}%)`]
}

// Tokens a byte on a session's first request, which measured 0.345 to 0.367.
const BYTE_TOKENS = 0.36

// The tokens a prompt of `msgs` holds, near enough to tell how close it is
// to the client's own compaction (server.ts, prepare): the latest base's
// count, and each message's as `s` counted it, or converted from its bytes.
export function promptTokens(s: Stats, msgs: readonly ApiMsg[]): number {
  return msgs.reduce((n, m) => n + (s.tokens[keyOf(m)] ?? JSON.stringify(m).length * BYTE_TOKENS), s.tokens[s.defs.key] ?? 0)
}

// The stats before any request is answered: the request alone, its count
// estimated from its bytes.
export function estimate(r: Sent): Stats {
  const bytes = r.defs.systemPrompt + r.defs.tools + r.messages.reduce((n, p) => n + p.bytes, 0)
  return { ...observe(undefined, r, Math.round(bytes * BYTE_TOKENS), 0), requests: 0, turns: 0 }
}

// Dollars, a minus before the sign, and none on what rounds to nothing.
export const money = (v: number) => (v.toFixed(2).startsWith('-') && Number(v.toFixed(2)) ? '-$' : '$') + Math.abs(v).toFixed(2)

// The session's cost without the shaver and as it was (cost.ts), the saving
// split by type of trim, each named for the base or the conversation (each a
// share of the cost without the shaver, as the saving is), with the client's
// own compactions the shaver kept it from needing. A note, saying what more
// than the conversation the sums cover, comes first, in « ».
export const costLines = (c: Cost, heading = 'Costs (session)', note?: string) => [
  ...(note ? [`  « ${note} »`, ''] : []),
  ...difference(heading, c.without, c.actual, money, ['if no shaver (estimated, if auto-compacted)', 'actual', 'saved']),
  '',
  '  Savings Breakdown',
  ...(split(c).length ? split(c) : ['    none yet']),
  '',
  '  Speedup',
  `    ${counted(Math.round(c.waitMs / 60_000), 'minute')} saved (by avoiding ${c.compactions} /autocompact)`,
]

const SAVED = [...BASE, 'tools', 'reasoning', 'messages', SUMMARIES, 'other']

// Each type named for its half, shares padded to 2 digits as in line(). A
// type that saved anything is shown, even if it rounds to $0.00. The base's
// shaves are a best case: a tool or skill the model then looks up costs turns
// the unshaved base wouldn't.
function split(c: Cost): string[] {
  const types = SAVED.filter((t) => c.saved[t])
  const width = Math.max(...types.map((t) => money(c.saved[t]).length))
  return types.map((t) => `    ${money(c.saved[t]).padStart(width)} (${String(percent(c.saved[t], c.without)).padStart(2)}%) ${BASE.includes(t) ? `base:${t} <best case>` : `conv:${t}`}`)
}

export const counted = (n: number, noun: string) => `${n.toLocaleString('en-US')} ${noun}${n === 1 ? '' : 's'}`

// What became of a session's summary requests (summary.ts): their records the
// prompt sends now (applied), those still to answer or waiting for a cold cache
// (pending), those that found nothing complete (empty), those that failed or
// were rejected (errors), and the rest (dropped); and the last that gave no
// record, how and when.
export type Forks = { applied: number; pending: number; errors: number; empty: number; dropped: number; failed?: { time: string; outcome: string; reason: string } }

// `elsewhere` are lines under the requests line for the rest of the session
// (info.ts): its ancestor conversations' and subagents' requests.
export function render(s: Stats, session: string, estimated = false, cost?: Cost, forks: Forks = { applied: 0, pending: 0, errors: 0, empty: 0, dropped: 0 }, costNote?: string, elsewhere: string[] = [], warnings: string[] = []): string {
  const total = s.inputTokens
  const by: Record<string, number> = {}
  const add = (k: string, n: number) => (by[k] = (by[k] ?? 0) + n)
  const sections: Record<string, number> = {}
  const fixed = s.tokens[s.defs.key] ?? 0
  const defBytes = s.defs.systemPrompt + s.defs.tools
  add('systemPrompt', (fixed * s.defs.systemPrompt) / defBytes)
  // The tools always loaded apart from the rest, which rules can defer or drop,
  // when the harness was known.
  const always = s.defs.toolsAlways
  if (always === undefined) add('tools', (fixed * s.defs.tools) / defBytes)
  else {
    add('tools-always-loaded', (fixed * always) / defBytes)
    add('tools-optional', (fixed * (s.defs.tools - always)) / defBytes)
  }
  for (const [name, n] of Object.entries(s.defs.sections ?? { 'system-prompt': s.defs.systemPrompt })) sections[name] = (sections[name] ?? 0) + (fixed * n) / defBytes

  const ref = day(s.time)
  const byDay: Record<number, number> = {}
  let frontier = 0
  s.messages.forEach((p, i) => {
    const born = (p.lineage && s.seen['lineage:' + p.lineage]) || s.seen[p.key]
    const ago = ref - day(born)
    for (const [kind, share] of sharesOf(p, s.tokens)) {
      if (kind === 'system' || kind.startsWith('system:')) {
        add('preamble', share)
        const name = kind.slice('system:'.length) || 'other'
        sections[name] = (sections[name] ?? 0) + share
      }
      else if (inFrontier(kind, i, s.ends)) frontier += share
      else {
        add(kind, share)
        byDay[ago] = (byDay[ago] ?? 0) + share
      }
    }
  })
  const toolRows = ['tools', 'tools-always-loaded', 'tools-optional'].filter((k) => k in by)
  const base = (by.systemPrompt ?? 0) + toolRows.reduce((n, k) => n + by[k], 0) + (by.preamble ?? 0)
  const conversation = total - base - frontier

  const window = `Context Window: ${s.window ? `${s.window.toLocaleString('en-US')} tokens${s.windowGuessed ? ' (guessing)' : ''}` : '(unknown)'}`
  const out = [`Session: ${session}`, `Model: ${s.model}`, window, ...(s.provider ? [`Provider: ${s.provider}`] : []), '', localTime(s.time), `${counted(s.requests, 'request')} across ${counted(s.turns, 'turn')}, spanning ${span(s.first, s.time)}`, ...elsewhere, ...(cost ? ['', 'Shaver Summary', '', ...costLines(cost, undefined, costNote)] : [])]
  const { failed, applied, pending, errors, empty, dropped } = forks
  const requests = applied + pending + errors + empty + dropped
  const last = failed ? [`      last failed: ${failed.outcome}, ${failed.reason}, ${localTime(failed.time)}`] : []
  // Applied and pending always; the rest only where there are some.
  const fates = [`${applied} applied`, `${pending} pending`, ...(empty ? [`${empty} empty`] : []), ...(errors ? [counted(errors, 'error')] : []), ...(dropped ? [`${dropped} dropped`] : [])]
  const fateLines = requests ? [`      ${fates.join(', ')}`, ...last] : []
  out.push('', estimated ? 'Context Details (estimated)' : 'Context Details', '', `  ${Math.round(total).toLocaleString('en-US')} total tokens`, '', head('Base', base, total), "  Session's fixed overhead. Above 15k? Run `shaver optimize`.")
  // The system prompt and the preamble by section, and the tools, side by
  // side.
  // BACKCOMPAT(2026-10-29)
  //   Before: stats named two sections skills-trimmed and tools-deferred.
  //   Shim: `renamed` shows them under today's names.
  //   Remove when: stats from before 2026-10-29 are no longer read.
  const renamed: Record<string, string> = { 'skills-trimmed': 'skills-shaved', 'tools-deferred': 'deferred-tools-list' }
  const baseRows: Array<[string, number]> = [...toolRows.map((k): [string, number] => [k, by[k]]), ...Object.entries(sections).map(([k, v]): [string, number] => [renamed[k] ?? k, v])]
  for (const [name, v] of baseRows.sort(([a], [z]) => (a < z ? -1 : a > z ? 1 : 0))) out.push(row(name, v, total))
  out.push('', head('Conversation', conversation, total), '  Earlier turns, already trimmed. Should stay small.', '    by type:')
  // Unrecognized notes show even when none are carried, with their first
  // lines, so a harness's new wording gets noticed (notes.ts).
  // The user's and the assistant's text first, then what replaces it, then
  // the rest by label.
  const FIRST = ['user', 'assistant', 'summary', 'memoir']
  for (const k of [...FIRST, ...REST_TYPES.filter((k) => !FIRST.includes(k)).sort(byLabel)]) {
    const unrecognized = k === 'harness:unrecognized' && !by.harness
    if (by[k] || unrecognized) out.push(row(label(k), by[k] ?? 0, total, 2))
    if (unrecognized) for (const line of s.unrecognized ?? []) out.push(`        ${line}`)
  }
  out.push('    by age:')
  if (byDay[0]) out.push(row('today', byDay[0], total, 2))
  for (const d of Object.keys(byDay).map(Number).filter((d) => d > 0).sort((a, b) => a - b)) out.push(row(`${d} day${d !== 1 ? 's' : ''} ago`, byDay[d], total, 2))
  out.push('', `    ${counted(requests, 'summary creation request')}`, ...fateLines)
  out.push('', head('Frontier', frontier, total), '  Recent turns, not yet eligible to trim. Okay if large.')
  // What needs attention, last: first the session's model if it has no price
  // now, whatever its earlier requests had (cost.ts counts those it left out),
  // then the caller's.
  const all = [...(modelOf(s.model, s.provider).price ? [] : [noPrice(s.model, s.provider)]), ...warnings]
  if (all.length) out.push('', 'WARNINGS', '', ...all.flatMap((w) => wrapped(w, '  - ', '    ')))
  return out.join('\n')
}

// A model with no price. One whose model and family are in no model file
// (models.ts, known) is also trimmed on DEFAULT's cache settings, Anthropic's:
// its lookback, write and read prices and horizon, which time trims and cold
// requests, may not fit it.
const noPrice = (model: string, provider: string | undefined) =>
  `NO PRICE FOR ${model}${provider ? ` (provider: ${provider})` : ''}: this conversation's costs and savings aren't being counted.${known(model) ? '' : " Shaver doesn't know this model either, so it may trim it inefficiently."}`

export const unpriced = (model: string, provider: string | undefined, costs: string, trims: string) =>
  known(model)
    ? `No price known to shaver for: ${model}\n${costs}${provider ? ` (provider: ${provider})` : ''}.`
    : `Model not known to shaver: ${model}\n${costs}, ${trims}`

// The report's width: its widest fixed line, the overhead's "Run `shaver
// optimize`." Words past it go to the next line, under the first's text.
const WIDTH = 61
// A newline in the text starts a line of its own; the first line of such a
// text is a heading, such as a model's name, and is kept whole.
function wrapped(text: string, first: string, rest: string): string[] {
  const [head, ...more] = text.split('\n')
  if (more.length) return [first + head, ...more.flatMap((t) => wrapped(t, rest, rest))]
  const lines: string[] = []
  let line = ''
  for (const w of text.split(' ')) {
    const prefix = lines.length ? rest : first
    if (line && prefix.length + line.length + 1 + w.length > WIDTH) lines.push(prefix + line), (line = w)
    else line = line ? `${line} ${w}` : w
  }
  return [...lines, (lines.length ? rest : first) + line]
}
