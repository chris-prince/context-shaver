// The answer to `shaver info`, from a conversation's state files, shared by
// the proxy (server.ts, stats) and scripts/info.ts, which gives it for any
// conversation with no proxy running.

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { counted, render, SUMMARIES, unpriced, type Forks, type Stats } from './stats.ts'
import { bareLines, history, latest, sessionOf } from './journal.ts'
import { addBare, cost, shown, type Cost } from './cost.ts'
import type { Summary } from './summary.ts'

// A conversation's records (summary.ts), how many of the oldest the memoir
// holds, and the dollars its summary forks have cost. They are kept apart from
// its state, which a request answered after a summary fork began, and prepared
// before it ended, would save over. `failed` is the last summary fork that gave
// no record (Forks, stats.ts); `recordedAt`, the turn the fork that made the
// last record was offered at (summary.ts, summaryForkOf).
// How each summary request ended (server.ts, the summary fork), as its step
// event's `outcome` says, counted from 2026-11-24 on.
export type Outcome = 'recorded' | 'salvaged' | 'nothing-complete' | 'rejected' | 'failed'
export type Summaries = { chain: Summary[]; merged?: number; spent: number; requests: number; failed?: Forks['failed']; recordedAt?: number; outcomes?: Partial<Record<Outcome, number>> }
export const summariesIn = (dir: string, key: string) => path.join(dir, `${key}.summaries.json`)
export function summariesFrom(dir: string, key: string): Summaries {
  try {
    const s = JSON.parse(readFileSync(summariesIn(dir, key), 'utf8'))
    return { ...s, requests: s.requests ?? s.chain.length }
  } catch {
    return { chain: [], spent: 0, requests: 0 }
  }
}

export const journalIn = (dir: string, key: string) => path.join(dir, `${key}.journal.jsonl`)

// A conversation's stats as its journal ends (journal.ts) and its cost so far
// (cost.ts), the requests journaled bare included.
export function journaled(dir: string, key: string, ttlMs: number): { stats?: Stats; cost?: Cost } {
  let c = cost(history(journalIn(dir, key)), ttlMs)
  for (const b of bareLines(journalIn(dir, key))) c = addBare(c, b)
  return { stats: latest(journalIn(dir, key)), cost: c }
}

// The rest of a conversation's session, which `shaver info`'s cost sums: its
// ancestor conversations, each one of its own once a compaction or rewind gave
// it a new first message (harness.ts, conversationId), and in a main
// conversation, its subagents: a Claude Code subagent's session ends in its
// agent ID where the main's ends in "main", and a Codex subagent's in its
// thread ID where the parent's is the session alone (journal.ts, sessionOf).
// A conversation going on from one in another session (Stats.from, as Claude
// Code's moved to the background) brings that session in too, and so on back.
// A key with no session (its first message alone) has none. `agent` is a
// subagent's ID; `spent`, its summary forks' dollars; `sides`, for one of side
// requests only (sideOnly), how many it journaled.
export type Other = { key: string; agent?: string; stats?: Stats; cost?: Cost; spent: number; sides?: number }

// Whether a conversation's journal holds side requests only: no stats, its
// requests all journaled bare, or none counted as a request (isSideRequest,
// stats.ts), as a Claude Code web search, a request of its own with its own
// first message, is from its x-claude-code-request-class. One from before
// the proxy was sent that header (2026-11-08 here) was journaled as a
// request, so is still a conversation of one request.
const sideOnly = (stats?: Stats) => !stats || stats.requests === 0
export function othersOf(dir: string, key: string, read: (key: string) => { stats?: Stats; cost?: Cost }): Other[] {
  const first = sessionOf(key)
  if (!first) return []
  const keys = readdirSync(dir)
    .filter((f) => f.endsWith('.journal.jsonl'))
    .map((f) => f.slice(0, -'.journal.jsonl'.length))
    // A journal moved aside (`<key>.pre-repair`) isn't a conversation's.
    .filter((k) => !k.includes('.'))
  const found = new Map<string, Other>()
  const sessions = [first]
  const fromOf = (stats?: Stats) => {
    const s = stats?.from && sessionOf(stats.from)
    if (s && !sessions.includes(s)) sessions.push(s)
  }
  fromOf(read(key).stats)
  for (let i = 0; i < sessions.length; i++) {
    const session = sessions[i]
    for (const k of keys) {
      if (k === key || found.has(k) || !k.startsWith(session)) continue
      // Between the session and the first message's hash: "main", a Claude
      // Code agent ID, a Codex thread ID, or nothing (a Codex parent's).
      const between = k.slice(session.length, Math.max(session.length, k.lastIndexOf('-')))
      const r = read(k)
      const sides = sideOnly(r.stats) ? [...history(journalIn(dir, k))].length + [...bareLines(journalIn(dir, k))].length : undefined
      const o: Other = { key: k, ...(between && between !== 'main' && { agent: between }), ...r, spent: summariesFrom(dir, k).spent, ...(sides !== undefined && { sides }) }
      found.set(k, o)
      fromOf(o.stats)
    }
  }
  return [...found.values()]
}

// A cost with its summary forks' spend, which is charged to the summaries'
// saving.
const withForks = (c: Cost, spent: number): Cost => ({ ...c, actual: c.actual + spent, saved: { ...c.saved, [SUMMARIES]: (c.saved[SUMMARIES] ?? 0) - spent } })

function plus(a: Cost, b: Cost): Cost {
  const saved = { ...a.saved }
  for (const [t, n] of Object.entries(b.saved)) saved[t] = (saved[t] ?? 0) + n
  return { ...a, without: a.without + b.without, actual: a.actual + b.actual, saved, compactions: a.compactions + b.compactions, waitMs: a.waitMs + b.waitMs }
}

// What the session's cost covers besides the conversation: its ancestor
// conversations and subagents, the side requests of journals with only those
// (sideOnly), but not those whose model has no price (unpricedOf warns of
// them).
function noteOf(others: Other[]): string | undefined {
  const shown = others.filter((o) => !sideOnly(o.stats) && o.cost)
  const histories = shown.filter((o) => !o.agent).length
  const agents = new Set(shown.flatMap((o) => o.agent ?? [])).size
  const sides = sidesOf(others)
  const parts = [...(histories ? [counted(histories, 'ancestor conv')] : []), ...(agents ? [counted(agents, 'subagent')] : []), ...(sides ? [counted(sides, 'side req')] : [])]
  if (!parts.length) return undefined
  return `Includes ${parts.join(', ')}.`
}

// The session's other conversations its costs leave out, by their model with
// no price.
function unpricedOf(others: Other[]): string[] {
  const by = new Map<string, { provider?: string; n: number }>()
  for (const o of others) {
    if (sideOnly(o.stats) || o.cost) continue
    const m = o.stats?.model ?? 'unknown'
    by.set(m, { provider: by.get(m)?.provider ?? o.stats?.provider, n: (by.get(m)?.n ?? 0) + 1 })
  }
  return [...by].map(([m, { provider, n }]) => unpriced(m, provider, `Costs omit ${counted(n, 'conv')}`, 'which may have been trimmed inefficiently.'))
}

// The requests and turns of the session's ancestor conversations, and of its
// subagents, a line each where there are any: those with stats, priced or not.
// A conversation's turns are its prompts', so each counts those it adds: a
// lone request at most its prompt, none if it's the client's compaction (whose
// turns are the conversation it compacts), and one going on from another
// (Stats.from) those past the other's; `s`, the conversation asking, already
// counts those of the one it goes on from.
function elsewhereOf(others: Other[], s: Stats): string[] {
  const turnsOf = new Map(others.map((o) => [o.key, o.stats?.turns ?? 0]))
  const added = (t: Stats) => (t.requests === 1 ? (t.compaction ? 0 : Math.min(t.turns, 1)) : Math.max(0, t.turns - (t.from ? turnsOf.get(t.from) ?? 0 : 0)))
  const line = (os: Other[], where: string) => {
    const shown = os.filter((o) => !sideOnly(o.stats))
    if (!shown.length) return []
    const requests = shown.reduce((n, o) => n + o.stats!.requests, 0)
    const counts = shown.some((o) => o.key === s.from) ? turnsOf.get(s.from!)! : 0
    const turns = Math.max(0, shown.reduce((n, o) => n + added(o.stats!), 0) - counts)
    return [`  + ${counted(requests, 'request')}${turns ? ` across ${counted(turns, 'turn')}` : ''}, in ${where}`]
  }
  const sides = sidesOf(others)
  return [...line(others.filter((o) => !o.agent), 'ancestor convs'), ...line(others.filter((o) => o.agent), 'subagents'), ...(sides ? [`  + ${counted(sides, 'side req')}`] : [])]
}

// The side requests of the session's journals with only those (sideOnly).
const sidesOf = (others: Other[]) => others.reduce((n, o) => n + (o.sides ?? 0), 0)

// What the proxy knows that the state files don't: the summary records that
// still fit the messages, and the requests no journal line was written for.
// Without a running proxy, no summary fork is in flight and none were missed.
// `searchOff`: Claude Code's tool search is off on this request, so it sends
// every tool in full and none can be deferred. `unread`: the warnings for
// the policy and model files the proxy couldn't read (unread.ts). `feed`:
// the warning that models.remote.json keeps failing to download (feed.ts).
export type Live = { valid: number; inFlight?: boolean; missed?: number; ignoredMarks?: number; searchOff?: boolean; unread?: string[]; feed?: string }

// The user's ENABLE_TOOL_SEARCH as journaled (stats.ts, toolSearchEnv):
// unset, or unknown where Claude Code wasn't started by the launcher.
const toolSearchValue = (v: string | undefined) => (v === undefined ? 'unknown' : v === '' ? 'unset' : v)

// `shaver info`'s text: the stats, or with none journaled yet, `estimated`
// ones; the cost with the summary forks' spend, summed over the session
// (othersOf); and the summary requests, each of which is running, or left a
// record or none. One that failed or whose answer was rejected is an error;
// one answering that nothing was complete, empty; and the rest dropped: a
// record replaced or no longer fitting the messages, or one from before
// outcomes were counted.
export function infoText(key: string, version: string, policy: string, s: Stats, estimated: boolean, whole: Cost | undefined, sums: Summaries, summarized: number, live: Live, all: Other[] = []): string {
  // A conversation with no priced request shows no cost (shown); one with
  // some leaves out the rest, which a warning counts.
  const c = shown(whole)
  const others = all.map((o) => ({ ...o, cost: shown(o.cost) }))
  const omitted = c ? [c, ...others.flatMap((o) => o.cost ?? [])].reduce((n, o) => n + (o.unpriced ?? 0), 0) : 0
  const session = c && others.reduce((t, o) => (o.cost ? plus(t, withForks(o.cost, o.spent)) : t), withForks(c, sums.spent))
  const applied = Math.min(summarized, live.valid)
  const pending = live.valid - applied + (live.inFlight ? 1 : 0)
  // BACKCOMPAT(2026-11-24)
  //   Before: the records file counted summary requests, not their outcomes.
  //   Shim: a request from before then that gave no record shows as dropped.
  //   Remove when: records files from before 2026-11-24 are no longer read.
  const o = sums.outcomes ?? {}
  const errors = (o.failed ?? 0) + (o.rejected ?? 0)
  const empty = o['nothing-complete'] ?? 0
  const forks: Forks = { applied, pending, errors, empty, dropped: sums.requests - applied - pending - errors - empty, ...(sums.failed && { failed: sums.failed }) }
  // After the model with no price (render): the remote file's failures, which
  // may be why, then the requests left out.
  const warnings = [
    ...(live.feed ? [live.feed] : []),
    ...(omitted ? [`Costs omit ${counted(omitted, 'request')} whose model had no price when it was made.`] : []),
    ...(live.unread ?? []),
    ...(c ? unpricedOf(others) : []),
    ...(live.missed ? [`Since shaver started, the journal missed ${counted(live.missed, 'request')}; see proxy.log.`] : []),
    ...(live.ignoredMarks ? [`The server ignored the explicit breakpoints on ${counted(live.ignoredMarks, 'request')}, reading the cache only as far as without them; see scripts/audit.ts.`] : []),
    ...(live.searchOff ? [`Tool deferral disabled. Set ENABLE_TOOL_SEARCH=true and restart Claude to fix it. Your current value is: ${toolSearchValue(s.toolSearchEnv)}`] : []),
  ]
  const text = render(s, key, estimated, session, forks, noteOf(others), elsewhereOf(others, s), warnings)
  return '```\n' + `Shaver Version: ${version} (Policy: ${policy})\n` + text + '\n```'
}
