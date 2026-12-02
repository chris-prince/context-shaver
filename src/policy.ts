// What to do to each kind of part, and when, and to the tools and skills the
// harness sends: a policy file of rule lists (README.md, "Policy"). With no
// file there are no rules, and the proxy passes requests through.

import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { Clock, Item, Kind } from './items.ts'
import type { Category } from './notes.ts'
import type { ToolRule } from './defer.ts'
import type { SkillRule } from './skills.ts'

export type Action = 'stub' | 'drop'
// Due once the item's request (or turn) is among the completed ones, leaving
// out the latest few: `eligible_after` is "4 requests" or "1 turn"; or, with
// "15000 tokens", once its kind's parts after it hold that many tokens, so the
// latest 15000 tokens of them are kept (trim.ts, newerTokens). The unit is
// taken singular or plural whatever the count. Eligible, as a trim waits for
// one worth its rewrite (trim.ts, decide).
type Rule = { action: Action; eligible_after: string }
type Unit = 'request' | 'turn' | 'token'
const AFTER = /^(\d+) (request|turn|token)s?$/

// A rule's `eligible_after` as its unit and count; none if it is neither.
export function afterOf(r: Pick<Rule, 'eligible_after'>): { on: Unit; wait: number } | undefined {
  const m = typeof r?.eligible_after === 'string' ? AFTER.exec(r.eligible_after) : null
  return m ? { on: m[2] as Unit, wait: Number(m[1]) } : undefined
}
// The user's and the assistant's text has rules of its own, each timed in
// tokens, at most one of each. A `summary` rule batches: once a request leaves
// that many tokens of completed turns uncovered by records, the proxy asks for
// the next record, which covers whole arcs up to the turn going on, not
// keeping the newest back as a drop by tokens does (summary.ts). A `memoir`
// rule keeps the newest: once the records hold more than that many tokens, the
// oldest are merged into the memoir (summary.ts). Without a rule, no records
// or no memoir.
type TextRule = { action: 'summary' | 'memoir'; eligible_after: string }
// Each kind's key. A policy lists every one, `[]` for a kind it doesn't trim
// (parsePolicy); a kind's rules are its key's alone (rulesFor).
const KEYS = { file_read_calls: 'file_read', file_edit_calls: 'file_edit', shell_calls: 'command', web_calls: 'web', skill_calls: 'skill', tool_search_calls: 'tool_search', other_tool_calls: 'tool', reasoning: 'reasoning' } as const satisfies Record<string,Kind>
type Key = keyof typeof KEYS
export type PartRules = Partial<Record<Key, Rule[]>> & { user_and_assistant_text?: TextRule[] }

// The harness's notes trimmed by a tool kind's rules (notes.ts): a note
// about a file by file_read_calls', a task's output by shell_calls'. Only their
// drops by requests or turns, as a note has no call to stub and no token
// count of its own; none for other notes.
const NOTE_KINDS: Partial<Record<Category, Kind>> = { file_note: 'file_read', task_output: 'command' }
export function noteRulesFor(p: PartRules, category: Category): Rule[] | undefined {
  const kind = NOTE_KINDS[category]
  return kind && rulesFor(p, kind)?.filter((r) => r.action === 'drop' && afterOf(r)?.on !== 'token')
}
// `conversation_shaver_rules` says, by kind, when the proxy stubs or drops a part of
// the conversation (trim.ts), and when it summarizes the rest.
// `tool_shaver_rules` says, by harness name, which tools it sends in full the
// proxy defers or drops, first matching rule winning (defer.ts); `shaver
// optimize` writes it. `skill_shaver_rules` shortens the skills the harness
// lists to the model, first matching rule winning (skills.ts); `shaver
// optimize` writes stubs into it. A file in an older form is put in this one
// when loaded (upgraded).
// `before_autocompact_rules`, at most one rule, as { "action": "trim",
// "eligible_within": "20000 tokens", "if_saves_at_least": "20000 tokens" },
// has the proxy, once the prompt comes within `eligible_within` of the
// client's own compaction, send it as a cold cache would, whatever the cache,
// if that saves at least `if_saves_at_least` (server.ts, prepare); with [] or
// none, never.
export type BeforeAutocompactRule = { action: 'trim'; eligible_within: string; if_saves_at_least: string }
export type Policy = { conversation_shaver_rules?: PartRules; tool_shaver_rules?: Record<string, ToolRule[]>; skill_shaver_rules?: SkillRule[]; before_autocompact_rules?: BeforeAutocompactRule[] }

const TOKENS = /^(\d+) tokens?$/
const tokensOf = (v: unknown) => {
  const m = typeof v === 'string' ? v.match(TOKENS) : null
  return m && Number(m[1]) > 0 ? Number(m[1]) : undefined
}

// The forced trim's proximity and least saving in tokens, if the policy sets one.
export function forcedTrimOf(p: Policy): { proximity: number; saves: number } | undefined {
  const r = p.before_autocompact_rules?.[0]
  return r && { proximity: tokensOf(r.eligible_within)!, saves: tokensOf(r.if_saves_at_least)! }
}

// The policy's summary and memoir rules as token counts, if it has them.
export function textRules(p: Policy): { summary?: number; memoir?: number } {
  const rules = p.conversation_shaver_rules?.user_and_assistant_text ?? []
  const at = (action: TextRule['action']) => {
    const r = rules.find((r) => r.action === action)
    return r && afterOf(r)!.wait
  }
  return { summary: at('summary'), memoir: at('memoir') }
}

// What each kind can be given. Only tool calls and skills have a stub.
const ACTIONS: Record<Kind, Action[]> = { tool: ['stub', 'drop'], file_read: ['stub', 'drop'], file_edit: ['stub', 'drop'], command: ['stub', 'drop'], web: ['stub', 'drop'],skill: ['stub', 'drop'], tool_search: ['drop'], reasoning: ['drop'] }

// The rules a kind is given: its key's, none without one.
export function rulesFor(p: PartRules, kind: Kind): Rule[] | undefined {
  return p[(Object.keys(KEYS) as Key[]).find((k) => KEYS[k] === kind)!]
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

export function parsePolicy(v: unknown): Policy {
  if (!isObject(v)) throw new Error('a policy is an object of rule lists')
  for (const [key, value] of Object.entries(v)) {
    if (key === 'conversation_shaver_rules') {
      if (!isObject(value)) throw new Error('policy: conversation_shaver_rules is not rule lists by kind')
      for (const [kind, rules] of Object.entries(value)) {
        if (kind === 'user_and_assistant_text') {
          if (!Array.isArray(rules)) throw new Error('policy: user_and_assistant_text is not a list of rules')
          for (const r of rules) {
            const after = afterOf(r)
            if (!after || after.on !== 'token' || after.wait <= 0 || Object.keys(r).length !== 2 || !['summary', 'memoir'].includes(r.action))
              throw new Error(`policy: bad user_and_assistant_text rule ${JSON.stringify(r)}; it's a summary or memoir, eligible after a token count`)
          }
          for (const action of ['summary', 'memoir'])
            if (rules.filter((r) => r.action === action).length > 1) throw new Error(`policy: user_and_assistant_text has more than one ${action} rule`)
          continue
        }
        if (!Object.hasOwn(KEYS, kind)) throw new Error(`policy: unknown part kind ${kind}`)
        if (!Array.isArray(rules)) throw new Error(`policy: ${kind} is not a list of rules`)
        for (const r of rules)
          if (!afterOf(r) || Object.keys(r).length !== 2 || !ACTIONS[KEYS[kind as Key]].includes(r.action))
            throw new Error(`policy: bad ${kind} rule ${JSON.stringify(r)}`)
      }
      for (const k of [...Object.keys(KEYS), 'user_and_assistant_text'])
        if (!(k in value)) throw new Error(`policy: conversation_shaver_rules needs ${k} (${k === 'user_and_assistant_text' ? '[] for no summaries' : '[] to trim none'})`)
    } else if (key === 'tool_shaver_rules') {
      if (!isObject(value) || !Object.values(value).every(Array.isArray)) throw new Error('policy: tool_shaver_rules is not rule lists by harness')
      for (const r of Object.values(value).flat())
        if (typeof r?.name !== 'string' || !['keep', 'defer', 'drop'].includes(r.action) || Object.keys(r).length !== 2) throw new Error(`policy: bad tool rule ${JSON.stringify(r)}`)
    } else if (key === 'skill_shaver_rules') {
      if (!Array.isArray(value)) throw new Error('policy: skill_shaver_rules is not a list of rules')
      // A stub keeps some sentences, or is a written line with the hash of what it replaces.
      const stub = (r: Record<string, unknown>) => (r.text === undefined ? Number.isInteger(r.sentences) && (r.sentences as number) >= 1 && r.replaces === undefined : typeof r.text === 'string' && typeof r.replaces === 'string' && r.sentences === undefined)
      for (const r of value)
        if (typeof r?.name !== 'string' || !['keep', 'stub', 'drop'].includes(r.action) || (r.action === 'stub' ? !stub(r) : r.sentences !== undefined || r.text !== undefined || r.replaces !== undefined))
          throw new Error(`policy: bad skill rule ${JSON.stringify(r)}`)
    } else if (key === 'before_autocompact_rules') {
      if (!Array.isArray(value)) throw new Error(`policy: ${key} is not a list of rules`)
      if (value.length > 1) throw new Error(`policy: ${key} has more than one rule`)
      for (const r of value)
        if (!isObject(r) || r.action !== 'trim' || Object.keys(r).length !== 3 || !tokensOf(r.eligible_within) || !tokensOf(r.if_saves_at_least))
          throw new Error(`policy: bad ${key} rule ${JSON.stringify(r)}; it's { "action": "trim", "eligible_within": "N tokens", "if_saves_at_least": "N tokens" }`)
    } else throw new Error(`policy: unknown key ${key}`)
  }
  if (!('conversation_shaver_rules' in v)) throw new Error('policy: conversation_shaver_rules is missing')
  return v as Policy
}

// Skill rules with any in the older form, naming skills by `match`, put in
// the current one. Sessions save the rules they were shortened by (server.ts).
export const skillRulesNow = (rules: (SkillRule & { match?: string })[]): SkillRule[] =>
  rules.map(({ match, ...r }) => (match === undefined ? r : { ...r, name: match }))

// A policy in an older form put in the current one, or none if it is current.
// The older forms: rule lists by kind and the summary and memoir thresholds at
// the top level; `skill_list`, whose rules name skills by `match`;
// `tool_list`, one list for Claude Code or lists by harness, whose rules may
// have `defer` true or false for the action; and `tools_not_deferred`, naming
// the tools Claude Code keeps, every other deferred; and part rules timed by
// `on` ("step" or "turn") and `wait`, a step as a request, or by `after`, both
// written as `eligible_after`; and the thresholds under
// `prompt_and_assistant_text`. Its part kinds keep their older keys, for
// keyedNow.
export function upgraded(v: Record<string, unknown>): Record<string, unknown> | undefined {
  const old = ['skill_list', 'tool_list', 'tools_not_deferred', 'summary_threshold_tokens', 'memoir_threshold_tokens']
  const kinds = Object.keys(v).filter((k) => ['tool', 'skill', 'tool_search', 'reasoning'].includes(k))
  const conv = isObject(v.conversation_shaver_rules) ? v.conversation_shaver_rules : {}
  const onWait = (r: unknown) => isObject(r) && ('on' in r || 'after' in r)
  const timedOlder = [...kinds.map((k) => v[k]), ...Object.values(conv)].some((rs) => Array.isArray(rs) && rs.some(onWait))
  if (!kinds.length && !timedOlder && !('prompt_and_assistant_text' in conv) && !old.some((k) => k in v)) return undefined
  const after = (wait: number, unit: string) => `${wait} ${unit}${wait === 1 ? '' : 's'}`
  const eligible = (r: Record<string, unknown>) => ('after' in r ? r.after : after(r.wait as number, r.on === 'step' ? 'request' : (r.on as string)))
  const timed = (rs: unknown) => (Array.isArray(rs) ? rs.map((r) => (onWait(r) ? { action: r.action, eligible_after: eligible(r) } : r)) : rs)
  type Older = { name: string; defer?: boolean; action?: string }
  const now = (rs: Older[]) => rs.map((r) => (r.defer === undefined ? r : { name: r.name, action: r.defer ? 'defer' : 'keep' }))
  const tools = v.tool_list
    ? Array.isArray(v.tool_list) ? { claude: now(v.tool_list) } : Object.fromEntries(Object.entries(v.tool_list as Record<string, Older[]>).map(([h, rs]) => [h, now(rs)]))
    : v.tools_not_deferred && { claude: [...(v.tools_not_deferred as string[]).map((name) => ({ name, action: 'keep' })), { name: '*', action: 'defer' }] }
  const skills = v.skill_list && skillRulesNow(v.skill_list as SkillRule[])
  const { user_and_assistant_text: had, prompt_and_assistant_text: older, ...convKinds } = conv
  const text = { ...(isObject(older) && older), ...(isObject(had) && had), ...Object.fromEntries(['summary_threshold_tokens', 'memoir_threshold_tokens'].filter((k) => k in v).map((k) => [k, v[k]])) }
  const parts = {
    ...Object.fromEntries([...Object.entries(convKinds), ...kinds.map((k) => [k, v[k]])].map(([k, rs]) => [k, timed(rs)])),
    ...(Object.keys(text).length && { user_and_assistant_text: text }),
  }
  const rest = Object.fromEntries(Object.entries(v).filter(([k]) => !kinds.includes(k) && !old.includes(k) && (k !== 'conversation_shaver_rules' || !isObject(v[k]))))
  return {
    ...(Object.keys(parts).length && { conversation_shaver_rules: parts }),
    ...(tools && { tool_shaver_rules: tools }),
    ...(skills && { skill_shaver_rules: skills }),
    ...rest,
  }
}

// Makes a policy file from the default if there is none, so the repo tracks
// only the default and edits to the file stay out of git.
export function seedPolicy(file: string, from: string): void {
  if (!existsSync(file) && existsSync(from)) copyFileSync(from, file)
}

// BACKCOMPAT(2026-12-01)
//   Before: the repo's own policy was policy.json, made from policy.default.json.
//   Shim: a policy.json in `dir` with no policy.local.json beside it is renamed
//   to policy.local.json, and its policy.json.old with it.
//   Remove when: upgrading from before 2026-12-01 is no longer supported.
export function renameOldPolicy(dir: string): void {
  const [old, now] = [path.join(dir, 'policy.json'), path.join(dir, 'policy.local.json')]
  if (!existsSync(old) || existsSync(now)) return
  renameSync(old, now)
  if (existsSync(`${old}.old`) && !existsSync(`${now}.old`)) renameSync(`${old}.old`, `${now}.old`)
}

// The tool rules a policy gives `harness`; none without any.
export const toolRulesOf = (p: Policy, harness: string | undefined): ToolRule[] | undefined => (harness === undefined ? undefined : p.tool_shaver_rules?.[harness])

// A top-level value as policy text: a rule to a line, or for lists by key, a
// list to each key.
function valueText(v: unknown): string {
  const one = (r: object) => `{ ${Object.entries(r).map(([k, x]) => `${JSON.stringify(k)}: ${JSON.stringify(x)}`).join(', ')} }`
  const listOf = (rs: readonly object[], pad: string) => (rs.length ? `[\n${rs.map((r) => pad + '  ' + one(r)).join(',\n')}\n${pad}]` : '[]')
  if (Array.isArray(v)) return listOf(v, '  ')
  if (!isObject(v)) return JSON.stringify(v)
  const lists = Object.entries(v as Record<string, object>)
  const field = (x: unknown) => (Array.isArray(x) ? listOf(x, '    ') : isObject(x) ? one(x) : JSON.stringify(x))
  return lists.length ? `{\n${lists.map(([k, x]) => `    ${JSON.stringify(k)}: ${field(x)}`).join(',\n')}\n  }` : '{}'
}

// A policy file's text with its top-level `name` set to `rules`, the rest of
// the text as it was, so edits by hand are kept; a file without `name` gets it
// added last.
export function withList(text: string, name: 'skill_shaver_rules' | 'tool_shaver_rules', rules: readonly object[] | Record<string, readonly object[]>): string {
  const list = valueText(rules)
  const at = spanOf(text, name)
  if (at) return text.slice(0, at.value) + list + text.slice(at.end)
  const close = text.lastIndexOf('}')
  const body = text.slice(0, close).trimEnd()
  return `${body}${body.endsWith('{') ? '' : ','}\n  ${JSON.stringify(name)}: ${list}\n${text.slice(close)}`
}

// Where a top-level key starts, and where its value starts and ends, read past
// strings; none if the text has no such key.
function spanOf(text: string, name: string): { key: number; value: number; end: number } | undefined {
  const string = (i: number) => {
    const end = /"(?:[^"\\]|\\.)*"/y
    end.lastIndex = i
    return end.exec(text)![0]
  }
  let depth = 0
  let key: { name: string; at: number } | undefined
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '"') {
      const s = string(i)
      key = depth === 1 ? { name: JSON.parse(s), at: i } : undefined
      i += s.length - 1
    } else if (ch === ':' && depth === 1 && key?.name === name) {
      const start = i + 1 + (text.slice(i + 1).length - text.slice(i + 1).trimStart().length)
      let d = 0
      for (let j = start; j < text.length; j++) {
        if (text[j] === '"') j += string(j).length - 1
        else if (text[j] === '[' || text[j] === '{') d++
        else if (text[j] === ']' || text[j] === '}') {
          if (--d === 0) return { key: key.at, value: start, end: j + 1 }
        }
      }
      throw new Error(`policy: ${name} is not closed`)
    } else if (ch === '{' || ch === '[') depth++
    else if (ch === '}' || ch === ']') depth--
    else if (ch === ',') key = undefined
  }
  return undefined
}

// The policy in a file, or none if there is no file. A file in an older form
// is rewritten in the current one, the old text kept beside it as `.old`.
// BACKCOMPAT(2026-10-29)
//   Before: policy files kept part rules at the top level, timed them with
//   "on" and "wait", put the summary thresholds at the top level or under
//   prompt_and_assistant_text, and named tools and skills in tool_list,
//   tools_not_deferred and skill_list, tool rules with "defer".
//   Shim: upgraded() rewrites such a file in the current form and keeps the
//   old text beside it as .old.
//   Remove when: upgrading from before 2026-10-29 is no longer supported.
//   Each file is rewritten the first time newer code loads it.
// BACKCOMPAT(2026-11-25)
//   Before: part rules were keyed `tool`, `skill`, `tool_search` (to
//   2026-11-22) and then `tool` and `tool:<kind>`, a key could be left out,
//   and so could a threshold.
//   Shim: keyedNow() writes them under the current keys, each kind with the
//   rules it ran with, a kind left out as [], and thresholds left out as no
//   summaries.
//   Remove when: upgrading from before 2026-11-25 is no longer supported, and
//   policies saved in logs from before then are no longer read (only Chris's
//   logs from 2026-11-22 on have `tool:` keys).
// BACKCOMPAT(2026-11-23)
//   Before: part rules were timed by `after`.
//   Shim: upgraded() writes it as `eligible_after`, the same way.
//   Remove when: upgrading from before 2026-11-23 is no longer supported, and
//   policies saved in logs from before then are no longer read.
// BACKCOMPAT(2026-12-01)
//   Before: up to c7bbb59 (2026-11-30), two policy values weren't rule lists.
//   user_and_assistant_text was an object of summary_threshold_tokens and
//   memoir_threshold_tokens, each a token count or "never", one left out
//   being off. The forced trim was force_trim_before_autocompact, an object
//   of on_proximity_to_autocompact and if_trim_saves_at_least, the saving
//   being the proximity when left out. And defaults had changed that files
//   made from older defaults still lacked: the memoir (15000 tokens, from
//   2026-10-25), a summary threshold of 15000 (20000 until 2026-11-07), and
//   dropping reasoning once 20000 tokens of newer reasoning follow it (from
//   2026-11-04).
//   Shim: ruledNow() writes both objects as rules, the same way, in a policy
//   file and a policy saved in the logs alike: each threshold that is a token
//   count as a summary or memoir rule; the forced trim as the one
//   before_autocompact_rules rule, in its place, the saving written out.
//   caughtUp() catches up a policy file with the text object, once, as it's
//   rewritten: a summary threshold without a memoir threshold gets the
//   memoir; a summary threshold of 20000 with the memoir's 15000 becomes
//   15000; and reasoning dropped only at the end of a turn is also dropped
//   after 20000 tokens. A policy saved in the logs is read as it ran, without
//   the catch-up. renameOldPolicy() (above) moves the file to its new name
//   first.
//   Remove when: upgrading from before 2026-12-01 is no longer supported, and
//   policies saved in logs from before then are no longer read.
// A policy in the current form, as a policy saved in the logs is read.
export function policyNow(v: unknown): Policy {
  if (!isObject(v)) return parsePolicy(v)
  const upgrade = upgraded(v)
  const keyed = keyedNow(upgrade ?? v, !!upgrade) ?? upgrade ?? v
  return parsePolicy(ruledNow(keyed) ?? keyed)
}

// A policy with its text thresholds and forced trim as rules (the shim
// above), or none if both are rules already. A threshold that is a token
// count is a rule; "never" or none is no rule. A forced trim that isn't an
// object is left for parsePolicy to refuse.
function ruledNow(v: Record<string, unknown>): Record<string, unknown> | undefined {
  const conv = v.conversation_shaver_rules
  const text = isObject(conv) ? conv.user_and_assistant_text : undefined
  const f = v.force_trim_before_autocompact
  if (!isObject(text) && !isObject(f)) return undefined
  let now = v
  if (isObject(text)) {
    for (const k of Object.keys(text))
      if (k !== 'summary_threshold_tokens' && k !== 'memoir_threshold_tokens') throw new Error(`policy: unknown user_and_assistant_text key ${k}`)
    const rule = (action: TextRule['action'], n: unknown) => (n === undefined || n === 'never' ? [] : [{ action, eligible_after: `${n} tokens` }])
    now = { ...now, conversation_shaver_rules: { ...conv, user_and_assistant_text: [...rule('summary', text.summary_threshold_tokens), ...rule('memoir', text.memoir_threshold_tokens)] } }
  }
  if (isObject(f)) {
    const trim = { action: 'trim', eligible_within: f.on_proximity_to_autocompact, if_saves_at_least: f.if_trim_saves_at_least ?? f.on_proximity_to_autocompact }
    now = Object.fromEntries(Object.entries(now).map(([k, x]) => (k === 'force_trim_before_autocompact' ? ['before_autocompact_rules', [trim]] : [k, x])))
  }
  return now
}

// A policy file with the text thresholds' object caught up with the defaults
// it was made before (the shim above), or none if it has rules already or
// nothing to catch up. Its reasoning is caught up only if it was the default's
// before then, dropped at the end of a turn and no other way.
function caughtUp(v: Record<string, unknown>): Record<string, unknown> | undefined {
  const conv = isObject(v.conversation_shaver_rules) ? v.conversation_shaver_rules : {}
  if (Array.isArray(conv.user_and_assistant_text)) return undefined
  const text = isObject(conv.user_and_assistant_text) ? conv.user_and_assistant_text : undefined
  const memoir = text && !('memoir_threshold_tokens' in text) && typeof text.summary_threshold_tokens === 'number' ? 15000 : text?.memoir_threshold_tokens
  const summary = text?.summary_threshold_tokens === 20000 && memoir === 15000 ? 15000 : text?.summary_threshold_tokens
  const r = Array.isArray(conv.reasoning) && conv.reasoning.length === 1 ? conv.reasoning[0] : undefined
  const turnEnd = isObject(r) && r.action === 'drop' && afterOf(r as Rule)?.on === 'turn' && afterOf(r as Rule)?.wait === 0
  if (memoir === text?.memoir_threshold_tokens && summary === text?.summary_threshold_tokens && !turnEnd) return undefined
  return {
    ...v,
    conversation_shaver_rules: {
      ...conv,
      ...(turnEnd && { reasoning: [r, { action: 'drop', eligible_after: '20000 tokens' }] }),
      ...(text && { user_and_assistant_text: { ...text, ...(summary !== undefined && { summary_threshold_tokens: summary }), ...(memoir !== undefined && { memoir_threshold_tokens: memoir }) } }),
    },
  }
}

// A policy's part rules under their current keys, with every key, or none if
// they have their current keys. `older`: the policy
// was in an older form (upgraded), so even without an older key it ran with
// every kind it left out untrimmed. Each kind gets the rules it ran with: up
// to 2026-11-22 `tool` ruled every tool call but skills (`skill`) and tool
// searches (`tool_search`), and a kind without a key wasn't trimmed; from
// then, each kind of tool call keyed `tool:<kind>` took the `tool` rules it
// could be given where it had no key of its own (a tool search, only its
// drops). `tool:file_search`, keyed for one day from 2026-11-23, is left out:
// its searches are shell calls, as they were again by the next. A missing
// threshold was off. A policy with none of the current keys but `reasoning`
// (which both forms have) is in an older form too, even with no older key:
// one with only thresholds trimmed nothing.
const isOlderKey = (k: string) => k === 'tool' || k === 'skill' || k === 'tool_search' || k.startsWith('tool:')
function keyedNow(v: Record<string, unknown>, older: boolean): Record<string, unknown> | undefined {
  const conv = isObject(v.conversation_shaver_rules) ? v.conversation_shaver_rules : {}
  const current = Object.keys(KEYS).some((k) => k !== 'reasoning' && k in conv)
  if (!older && current && !Object.keys(conv).some(isOlderKey)) return undefined
  const rules = (k: string) => (Array.isArray(conv[k]) ? (conv[k] as Rule[]) : undefined)
  const tool = rules('tool')
  const fallback = Object.keys(conv).some((k) => k.startsWith('tool:'))
  const rest = Object.fromEntries(Object.entries(conv).filter(([k]) => !isOlderKey(k) && k !== 'user_and_assistant_text'))
  return {
    ...v,
    conversation_shaver_rules: {
      file_read_calls: rules('tool:file_read') ?? tool ?? [],
      file_edit_calls: rules('tool:file_edit') ?? tool ?? [],
      shell_calls: rules('tool:command') ?? tool ?? [],
      web_calls: rules('tool:web') ?? tool ?? [],
      skill_calls: rules('tool:skill') ?? rules('skill') ?? (fallback ? tool : undefined) ?? [],
      tool_search_calls: rules('tool:tool_search') ?? rules('tool_search') ?? (fallback ? tool?.filter((r) => r.action === 'drop') : undefined) ?? [],
      other_tool_calls: tool ?? [],
      reasoning: rules('reasoning') ?? [],
      ...rest,
      user_and_assistant_text: conv.user_and_assistant_text ?? [],
    },
  }
}

export function loadPolicy(file: string): Policy | undefined {
  if (!existsSync(file)) return undefined
  const v = JSON.parse(readFileSync(file, 'utf8'))
  if (!isObject(v)) return parsePolicy(v)
  const upgrade = upgraded(v)
  const caught = caughtUp(upgrade ?? v)
  const keyed = keyedNow(caught ?? upgrade ?? v, !!upgrade) ?? caught ?? upgrade
  const now = ruledNow(keyed ?? v) ?? keyed
  if (!now) return parsePolicy(v)
  const policy = parsePolicy(now)
  copyFileSync(file, `${file}.old`)
  writeFileSync(file, `{\n${Object.entries(now).map(([k, x]) => `  ${JSON.stringify(k)}: ${valueText(x)}`).join(',\n')}\n}\n`)
  return policy
}

// What is due to an item at a clock: the strongest due rule's action, drop
// over stub. `newer` is the tokens of its kind's parts after it, at the clock.
// A token rule reaches only completed requests, as the others do.
export function treatment(rules: readonly Rule[] = [], it: Pick<Item, 'request' | 'turn'>, c: Clock, newer = 0): Action | undefined {
  const due = rules.filter((r) => {
    const { on, wait } = afterOf(r)!
    if (on === 'token') return it.request && it.request <= c.requests && newer >= wait
    return on === 'request' ? it.request && it.request <= c.requests - wait : it.turn && it.turn <= c.turns - wait
  })
  return due.some((r) => r.action === 'drop') ? 'drop' : due.length ? 'stub' : undefined
}
