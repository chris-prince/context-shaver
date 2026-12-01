// What the proxy tells an LLM gateway of itself, as headers on each request it
// sends, for a gateway that logs a request's headers to read the proxy's cost
// by. Sent only with SHAVER_SEND_HTTP_HEADERS_WITH_PREFIX set, each named
// `<prefix>-<name>` (a prefix of x-shaver gives x-shaver-version-hash):
//
// - version-hash: the proxy's version (server.ts, version).
// - policy-hash: the policy it runs, hashed (policyHash), or `passthrough`.
// - list-cost-usd: what requests cost at list prices: their usage as the API
//   gave it, at models.ts's prices, and the proxy's own summary forks.
// - list-savings-estimated-usd: what cost.ts estimates they saved, at the
//   same prices: the cost without the proxy, modelled, less the list cost. So
//   the cost without it is the two summed.
//
// The two amounts are the session's, for one model, since they were last
// sent: a request's own cost is known only once it's answered, after its
// headers have gone, so it goes on the session's next request with that
// model, from whichever conversation, on its first upstream send only. Summed,
// a session's rows give what the proxy counted for it, but for what was
// answered after its last request, and what a crash lost.
// Keyed by model too, so the rows that carry the amounts are of the model
// that spent them, for a gateway's columns to slice by.

import { createHash } from 'node:crypto'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { Cost } from './cost.ts'
import type { Policy } from './policy.ts'

// The headers' prefix, or none to send none.
export const headerPrefix = process.env.SHAVER_SEND_HTTP_HEADERS_WITH_PREFIX || undefined

// Whether a prefix makes valid header names (RFC 9110's token); one that
// doesn't would fail every request.
export const validPrefix = (p: string) => /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(p)

// The session a conversation is in, as its harness names it: the session ID
// its key starts with (harness.ts, conversationId), shared by the session's
// main conversation, subagents and side requests. A key with none is its own.
export const sessionIn = (key: string): string => key.match(/^[a-z]+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=-|$)/)?.[0] ?? key

// A policy's hash: its JSON with keys sorted, so the hash is of what it says,
// not how the file is laid out. Not counted: the skill and tool lists `shaver
// optimize` writes, which differ from user to user by what each has, so only
// the rest, the rules a user would change by hand, set a policy apart.
export function policyHash(p: Policy): string {
  const { skill_shaver_rules: _s, tool_shaver_rules: _t, ...rest } = p as Record<string, unknown>
  return createHash('sha256').update(sorted(rest)).digest('hex').slice(0, 12)
}

const sorted = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(sorted).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${sorted((v as Record<string, unknown>)[k])}`).join(',')}}` : JSON.stringify(v)

// The headers every request gets.
export const tags = (prefix: string, version: string, policy: string): Record<string, string> => ({ [`${prefix}-version-hash`]: version, [`${prefix}-policy-hash`]: policy })

// Dollars, as gateways log them: fixed digits, which stay plain decimals
// however small, to well under a token's price.
const usd = (v: number) => v.toFixed(8)

type Amounts = { cost: number; savings: number }

// The cost each session and model has yet to report. Kept in memory, and
// across restarts in one file: saved at exit (save), added to what another
// proxy on the same folder saved there, and read at startup (load), which
// deletes it, so a proxy that then crashes leaves nothing to report twice.
export class Unreported {
  private unreported = new Map<string, Amounts>()
  private prefix: string
  constructor(prefix: string) {
    this.prefix = prefix
  }

  // What a conversation's cost became, once a request of its was answered,
  // added to its session's. A cost turned undefined (a model with no price,
  // cost.ts) adds nothing, then or later.
  accrue(session: string | undefined, model: string, was: Cost | undefined, now: Cost | undefined): void {
    if (!was || !now) return
    this.add(session, model, now.actual - was.actual, now.without - now.actual - (was.without - was.actual))
  }

  // A summary fork's spend: a cost the proxy alone made, so it's taken out of
  // the saving.
  accrueFork(session: string | undefined, model: string, dollars: number): void {
    this.add(session, model, dollars, -dollars)
  }

  // The amounts a request carries, taken from what its session and model have
  // yet to report, or none when that's nothing.
  report(session: string | undefined, model: string): Record<string, string> {
    const k = session && `${session}\0${model}`
    const o = k ? this.unreported.get(k) : undefined
    if (!o) return {}
    this.unreported.delete(k as string)
    return { [`${this.prefix}-list-cost-usd`]: usd(o.cost), [`${this.prefix}-list-savings-estimated-usd`]: usd(o.savings) }
  }

  load(file: string): void {
    for (const [k, o] of saved(file)) this.addKey(k, o.cost, o.savings)
    rmSync(file, { force: true })
  }

  save(file: string): void {
    const all = new Map(saved(file))
    for (const [k, o] of this.unreported) {
      const a = all.get(k) ?? { cost: 0, savings: 0 }
      all.set(k, { cost: a.cost + o.cost, savings: a.savings + o.savings })
    }
    if (all.size) writeFileSync(file, JSON.stringify([...all]))
  }

  private add(session: string | undefined, model: string, cost: number, savings: number): void {
    if (session && (cost || savings)) this.addKey(`${session}\0${model}`, cost, savings)
  }

  private addKey(k: string, cost: number, savings: number): void {
    const o = this.unreported.get(k) ?? { cost: 0, savings: 0 }
    this.unreported.set(k, { cost: o.cost + cost, savings: o.savings + savings })
  }
}

// What a file saved, or nothing: none saved, or one a crash cut short, which
// is said.
function saved(file: string): [string, Amounts][] {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  try {
    return JSON.parse(text)
  } catch {
    console.error(`shaver: ${file} could not be read, so its unreported costs are lost`)
    return []
  }
}
