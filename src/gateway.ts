// What the proxy tells an LLM gateway of itself, as headers on the requests
// it sends, for a gateway that logs a request's headers to read the proxy's
// cost by. Sent only with SHAVER_SEND_HTTP_HEADERS_WITH_PREFIX set, each
// named `<prefix>-<name>` (a prefix of x-shaver gives x-shaver-version-hash).
//
// Each upstream response gets a report, and the session's next upstream send
// carries it, from whichever conversation, oldest first: an
// answer's cost is known only once it's complete, after its own headers have
// gone. So all of a row's headers but carrier-request-id (below) describe one
// earlier response, never the request they ride on, and a gateway dropping
// rows by policy-hash drops only those responses' amounts. A report:
//
// - version-hash: the proxy's version (server.ts, version).
// - model: the model the response's request named, as the client named it,
//   so a row is read without joining it to the request it rides on, whose
//   model may differ.
// - policy-hash: the state the response's request was sent in: the policy,
//   hashed (policyHash), or `frozen` for a request the policy didn't shave,
//   sent as the last shape that worked, its conversation's shaving frozen
//   (server.ts, Freeze), or as it came after a refusal.
// - list-cost-usd: what the response cost at list prices, its usage as the
//   API gave it at models.ts's prices; or a summary fork's, the proxy's own.
// - list-savings-estimated-usd: what cost.ts estimates it saved, at the same
//   prices: the cost without the proxy, modelled, less the list cost. So the
//   cost without it is the two summed.
// - request-id: the carrier-request-id (below) of the send whose response
//   this is, so a gateway joins a report to the row it describes; none for a
//   send that had none.
//
// Apart from the report, each send the proxy prepared carries its own:
//
// - carrier-request-id: an ID of the send carrying the headers, the same for
//   each try of one prepared request (a refusal's resend, or sent as it came
//   after one): its conversation's key and the conversation's internal ID for
//   it (server.ts, idsOf), as `<key>.r<id>`. For matching only: its form may
//   change, so a gateway reads nothing out of it.
//
// A refusal or an error, resends' included, gets a report with no amounts,
// as does an answer whose model has no price, so a gateway counts
// responses by state from the rows that carry a report. Summed, a session's
// rows give what the
// proxy counted for it, but for what was answered after its last request,
// what a crash lost, and requests with no session (no messages), which
// carry and get nothing. Passthrough prices nothing, so each of its
// requests carries just its own version and `passthrough`.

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

// A send's carrier-request-id (above): its conversation's key and its internal ID there.
export const reqId = (key: string, id: number): string => `${key}.r${id}`

// The headers a passthrough request gets: it prices nothing, so reports
// nothing, and its state is the same for every request.
export const tags = (prefix: string, version: string, policy: string): Record<string, string> => ({ [`${prefix}-version-hash`]: version, [`${prefix}-policy-hash`]: policy })

// Dollars, as gateways log them: fixed digits, which stay plain decimals
// however small, to well under a token's price.
const usd = (v: number) => v.toFixed(8)

// One upstream response's report: the proxy's version and the state its
// request was sent in, and for an answer the API priced, what it cost and
// saved; and the carrier-request-id of the send it answered, if it had one.
type Report = { version: string; model: string; policy: string; cost?: number; savings?: number; req?: string }

// The reports each session has yet to send, oldest first. Kept in
// memory, and across restarts in one file: saved at exit (save), added to
// what another proxy on the same folder saved there, and read at startup
// (load), which deletes it, so a proxy that then crashes leaves nothing to
// report twice.
export class Unreported {
  private waiting = new Map<string, Report[]>()
  private prefix: string
  private version: string
  private policy: string
  constructor(prefix: string, version: string, policy: string) {
    this.prefix = prefix
    this.version = version
    this.policy = policy
  }

  // An answer's report, once it's complete or cut off: sent in state
  // `policy` as send `req`, its conversation's cost went from `was` to `now`.
  // An answer counted as unpriced (a model with no price, cost.ts) gives a
  // report with no amounts, so a gateway can tell it from one that cost
  // nothing.
  accrue(session: string | undefined, model: string, policy: string, was: Cost | undefined, now: Cost | undefined, req?: string): void {
    const amounts = was && now && (now.unpriced ?? 0) === (was.unpriced ?? 0) ?{ cost: now.actual - was.actual, savings: now.without - now.actual - (was.without - was.actual) } : {}
    this.push(session, { version: this.version, model, policy, ...amounts, req })
  }

  // A refusal's or error's report: unbilled, so no amounts.
  refused(session: string | undefined, model: string, policy: string, req?: string): void {
    this.push(session, { version: this.version, model, policy, req })
  }

  // A summary fork's report: a cost the proxy alone made, under its policy,
  // so taken out of the saving.
  accrueFork(session: string | undefined, model: string, dollars: number, req?: string): void {
    this.push(session, { version: this.version, model, policy: this.policy, cost: dollars, savings: -dollars, req })
  }

  // The header naming the send that carries it, or none for a send with no ID.
  carrier(req: string | undefined): Record<string, string> {
    return req ? { [`${this.prefix}-carrier-request-id`]: req } : {}
  }

  // The headers an upstream send carries: its session's oldest report,
  // taken, or none when there's none.
  report(session: string | undefined): Record<string, string> {
    const o = session ? this.waiting.get(session)?.shift() : undefined
    if (!o) return {}
    return {
      ...tags(this.prefix, o.version, o.policy),
      [`${this.prefix}-model`]: o.model,
      ...(o.cost !== undefined && { [`${this.prefix}-list-cost-usd`]: usd(o.cost) }),
      ...(o.savings !== undefined && { [`${this.prefix}-list-savings-estimated-usd`]: usd(o.savings) }),
      ...(o.req && { [`${this.prefix}-request-id`]: o.req }),
    }
  }

  load(file: string): void {
    for (const [k, list] of saved(file)) this.waiting.set(k, [...(this.waiting.get(k) ?? []), ...list])
    rmSync(file, { force: true })
  }

  save(file: string): void {
    const all = new Map(saved(file))
    for (const [k, list] of this.waiting) if (list.length) all.set(k, [...(all.get(k) ?? []), ...list])
    if (all.size) writeFileSync(file, JSON.stringify([...all]))
  }

  private push(session: string | undefined, o: Report): void {
    if (!session) return
    this.waiting.set(session, [...(this.waiting.get(session) ?? []), o])
  }
}

// What a file saved, or nothing: none saved, or one a crash cut short, which
// is said.
function saved(file: string): [string, Report[]][] {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  let list: [string, Report[] | { cost: number; savings: number }][]
  try {
    list = JSON.parse(text)
  } catch {
    console.error(`shaver: ${file} could not be read, so its unreported costs are lost`)
    return []
  }
  // BACKCOMPAT(2026-12-02)
  //   Before: the file held one sum of cost and savings for each session and
  //   model, keyed `<session>\0<model>`, with no version or policy.
  //   Shim: each sum is read as one report of its session, its model from
  //   the key, its version and policy `unknown`.
  //   Remove when: upgrading from before 2026-12-02 is no longer supported.
  //   The file is read and deleted at a proxy's first startup.
  return list.map(([k, v]) => {
    if (Array.isArray(v)) return [k, v]
    const [session, model = 'unknown'] = k.split('\0')
    return [session, [{ version: 'unknown', model, policy: 'unknown', ...v }]]
  })
}
