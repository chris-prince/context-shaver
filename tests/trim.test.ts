import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { blocks, clockNow, clockOf, isPrompt, requestsOf, turnsOf, type ApiMsg, type Clock } from '../src/items.ts'
import { hash } from '../src/log.ts'
import { afterOf, forcedTrimOf, loadPolicy, parsePolicy, policyNow, layeredPolicy, mergedPolicy, settleLocalPolicy, shownPolicy, skillRulesNow, textRules, treatment, upgraded, withList, type PartRules } from '../src/policy.ts'
import { unreadWarning } from '../src/unread.ts'
import { shaveSkills, type SkillRule } from '../src/skills.ts'
import { anchored, apply, counting, decide, entriesOf, freedSystem, isStubbed, liveEnd, markedTtl, positionsOf, reachOf, readThrough, seedOf, settledEnd, sizeOf, STUB, stub, stubHeredocs, transitions, trimmedEnd, trimmedInTurn, fullyTrimmed, markedSystem, unmarked, type Applied, wholeSeedOf, writeCost } from '../src/trim.ts'
import { modelOf } from '../src/models.ts'
import { RESPONSES } from '../src/responses.ts'

const long = 'x'.repeat(5000)
type Rules = NonNullable<PartRules['other_tool_calls']>
// `rs` for every kind of tool call but skills and tool searches.
const allCalls = (rs: Rules): PartRules => ({ file_read_calls: rs, file_edit_calls: rs, shell_calls: rs, web_calls: rs, other_tool_calls: rs })
// Part rules listing every key, untrimmed and without summaries but for `over`.
const full = (over: object = {}) => ({ ...allCalls([]), skill_calls: [], tool_search_calls: [], reasoning: [], user_and_assistant_text: [], ...over })
// Summary and memoir rules at these token counts, either left out if none.
const textAt = (summary?: number, memoir?: number) => [
  ...(summary ? [{ action: 'summary', eligible_after: `${summary} tokens` }] : []),
  ...(memoir ? [{ action: 'memoir', eligible_after: `${memoir} tokens` }] : []),
]
const stubAll: PartRules = { ...allCalls([{ action: 'stub', eligible_after: '0 requests' }]), reasoning: [{ action: 'drop', eligible_after: '0 turns' }] }
const dropAll: PartRules = { ...allCalls([{ action: 'drop', eligible_after: '0 requests' }]), reasoning: [{ action: 'drop', eligible_after: '0 turns' }] }
const policy = parsePolicy(JSON.parse(readFileSync(new URL('../policy.stock.json', import.meta.url), 'utf8')))
const committed = policy.conversation_shaver_rules!

// The messages with a breakpoint on the last block, as Claude Code sends them.
const tailed = (msgs: readonly ApiMsg[]): ApiMsg[] =>
  msgs.map((m, i) => {
    if (i < msgs.length - 1) return m
    const c = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content
    return { ...m, content: c.map((b, j) => (j < c.length - 1 ? b : { ...b, cache_control: { type: 'ephemeral', ttl: '1h' } })) }
  })
// Gating with a breakpoint on the last block, against a cache that holds an
// entry at every block of `cached` (none, for a cold one), so either request
// can read up to its first change.
const gate = (before: readonly ApiMsg[], after: readonly ApiMsg[], cached: readonly ApiMsg[], model = 'claude-haiku-5-5', thinking = new Map<string, number>()) =>
  decide(tailed(before), tailed(after), new Set(positionsOf(cached, 's', thinking).map((p) => p.prefix)), 's', modelOf(model), thinking)

test('with no later request to share its savings (horizon 0, a compaction), a trim advances only where it costs nothing more now', () => {
  const msgs: ApiMsg[] = [
    { role: 'user', content: 'a' },
    { role: 'assistant', content: [{ type: 'text', text: long }] },
    { role: 'user', content: 'b' },
    // What follows the trim, which advancing writes again.
    { role: 'assistant', content: [{ type: 'text', text: 'c'.repeat(20_000) }] },
    { role: 'user', content: 'd' },
  ]
  const trimmed = [msgs[0], { role: 'assistant' as const, content: [{ type: 'text', text: 'short' }] }, ...msgs.slice(2)]
  const at = (cached: readonly ApiMsg[], horizon: number) =>
    decide(tailed(msgs), tailed(trimmed), new Set(positionsOf(cached, 's', new Map()).map((p) => p.prefix)), 's', modelOf('claude-haiku-5-5'), new Map(), false, horizon).advanced
  // Warm: the rewrite pays back over later requests, but not on this one.
  assert.equal(at(msgs.slice(0, 4), 100), true)
  assert.equal(at(msgs.slice(0, 4), 0), false)
  // Cold: both write everything, so the trim is cheaper even on this one.
  assert.equal(at([], 0), true)
})

// The items an application changed, counted by kind and treatment.
const byKind = (a: Applied) => transitions({ msgs: [], origin: [], treated: new Map() }, a)
// The transitions with the tool groups' kinds counted as tool, for tests of
// the tool rules in general; byKind keeps them apart.
const counts = (a: Applied) => {
  const out: Record<string, number> = {}
  for (const [k, n] of Object.entries(byKind(a))) {
    const key = k.replace(/^(file_read|file_edit|command|web):/, 'tool:')
    out[key] = (out[key] ?? 0) + n
  }
  return out
}

// A turn as Claude Code sends it: prompt, a response with thinking and a tool
// call, its result, a response with thinking and an answer, and a
// mid-conversation system message.
function turn(n: number, tool: string, input: Record<string, unknown>): ApiMsg[] {
  const id = `toolu_${n}`
  return [
    { role: 'user', content: n === 1 ? [{ type: 'text', text: '<system-reminder>\ncontext\n</system-reminder>' }, { type: 'text', text: `prompt ${n}` }] : `prompt ${n}` },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm', signature: 'sig' }, { type: 'tool_use', id, name: tool, input }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: long, cache_control: { type: 'ephemeral' } }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm', signature: 'sig' }, { type: 'text', text: `answer ${n}` }] },
    { role: 'system', content: 'reminder' },
  ]
}
const msgs = [...turn(1, 'Write', { file_path: 'a.txt', content: long }), ...turn(2, 'Bash', { command: 'seq 1 3000' }), ...turn(3, 'Bash', { command: 'ls' })]
// The messages with no thinking before the answers, so a call dropped leaves
// its thinking beside text, which the API takes, not beside the answer's
// thinking, which it refuses (applyAt): for tests of which rules reach what.
const plainAnswers = (ms: readonly ApiMsg[]): ApiMsg[] =>
  ms.map((m) => (m.role === 'assistant' && blocks(m).some((b) => b.type === 'text') ? { ...m, content: blocks(m).filter((b) => b.type !== 'thinking') } : m))

test('prompts: user text, not tool results or reminders', () => {
  assert.equal(isPrompt(msgs[0]), true)
  assert.equal(isPrompt(msgs[2]), false)
  assert.equal(isPrompt({ role: 'user', content: '<system-reminder>x</system-reminder>' }), false)
  assert.equal(isPrompt({ role: 'user', content: '[Request interrupted by user]' }), false)
  assert.equal(isPrompt({ role: 'user', content: '<environment_context>\n  <current_date>2026-10-16</current_date>\n</environment_context>' }), false)
  assert.equal(isPrompt({ role: 'user', content: "<system-update>\nToday's date is now: Mon Nov 09 2026\n</system-update>" }), false)
  assert.equal(isPrompt({ role: 'user', content: '<conversation-checkpoint>\nThe following is a summary\n</conversation-checkpoint>' }), false)
  assert.deepEqual(turnsOf(msgs).completed, 2)
  // Two assistant messages a turn; the sixth is the latest request.
  assert.deepEqual(requestsOf(msgs).completed, 5)
  assert.deepEqual(requestsOf(msgs).requestOf.slice(0, 5), [0, 1, 1, 2, 2])
})

test('a rule is due once its unit is completed, past the wait', () => {
  const it = { kind: 'tool' as const, id: 't', request: 3, turn: 2 }
  const stubAt = (requests: number) => treatment([{ action: 'stub', eligible_after: '1 request' }], it, { requests, turns: 0 })
  assert.deepEqual([3, 4].map(stubAt), [undefined, 'stub'])
  // Singular or plural is read the same whatever the count.
  assert.deepEqual(afterOf({ action: 'stub', eligible_after: '1 requests' }), { on: 'request', wait: 1 })
  assert.deepEqual(afterOf({ action: 'stub', eligible_after: '4 turn' }), { on: 'turn', wait: 4 })
  const both = [{ action: 'stub', eligible_after: '0 requests' }, { action: 'drop', eligible_after: '0 turns' }] as const
  assert.equal(treatment([...both], it, { requests: 3, turns: 1 }), 'stub')
  assert.equal(treatment([...both], it, { requests: 3, turns: 2 }), 'drop') // the stronger wins
  // Before the first prompt is turn 0, which no rule reaches.
  assert.equal(treatment([{ action: 'drop', eligible_after: '0 turns' }], { ...it, turn: 0 }, { requests: 9, turns: 9 }), undefined)
})

test('a policy file is checked', () => {
  assert.deepEqual(Object.keys(policy), ['conversation_shaver_rules', 'tool_shaver_rules', 'skill_shaver_rules', 'log_step_events'])
  assert.deepEqual(Object.keys(committed), ['file_read_calls', 'file_edit_calls', 'shell_calls', 'web_calls', 'skill_calls', 'tool_search_calls', 'other_tool_calls', 'reasoning', 'user_and_assistant_text'])
  // Each bad part beside a complete policy's, so it alone is refused.
  const parts = (v: object) => ({ conversation_shaver_rules: Array.isArray(v) ? v : full(v) })
  const tools = (v: unknown) => ({ ...parts({}), tool_shaver_rules: v })
  const skills = (v: unknown) => ({ ...parts({}), skill_shaver_rules: v })
  const text = (...rs: object[]) => parts({ user_and_assistant_text: rs })
  const rule = (r: object) => parts({ shell_calls: [r] })
  // Text rules are a summary or memoir, eligible after a token count, one each;
  // the thresholds' object is read only through the upgrade (policyNow).
  const summary = { action: 'summary', eligible_after: '15000 tokens' }
  for (const bad of [parts({ user_and_assistant_text: { summary_threshold_tokens: 15000, memoir_threshold_tokens: 15000 } }), text({ action: 'drop', eligible_after: '1 token' }), text({ action: 'summary', eligible_after: '0 tokens' }), text({ action: 'summary', eligible_after: '2 turns' }), text({ action: 'memoir', eligible_after: '20k tokens' }), text({ ...summary, wait: 1 }), text(summary, summary)])
    assert.throws(() => parsePolicy(bad), JSON.stringify(bad))
  assert.doesNotThrow(() => parsePolicy(text(summary, { action: 'memoir', eligible_after: '1 token' })))
  for (const bad of [[], { tools: [] }, parts([]), parts({ shell_calls: {} }), parts({ tools: [] }), parts({ tool: [] }), parts({ 'tool:command': [] }), tools('x'), tools({ claude: {} }), tools({ claude: [{ name: 'x' }] }), tools({ codex: [{ name: 'x', defer: true }] }), tools({ codex: [{ name: 'x', action: 'stub' }] }), tools({ codex: [{ name: 'x', action: 'keep', defer: true }] }), rule({ action: 'stub', eligible_after: '-1 request' }), rule({ action: 'stub', eligible_after: '1 step' }), rule({ action: 'stub', eligible_after: '1request' }), rule({ after: 1, action: 'stub' }), rule({ eligible_after: '1 turn', wait: 1, action: 'stub' }), rule({ on: 'step', wait: 1, action: 'stub' }), parts({ reasoning: [{ action: 'stub', eligible_after: '0 turns' }] }), skills({}), skills([{ name: 'x', action: 'stub' }]), skills([{ name: 'x', action: 'drop', sentences: 1 }]), skills([{ action: 'keep' }]), skills([{ match: 'x', action: 'keep' }]), skills([{ name: 'x', action: 'stub', text: 'a line' }]), skills([{ name: 'x', action: 'stub', text: 'a line', replaces: 'h', sentences: 1 }]), skills([{ name: 'x', action: 'drop', text: 'a line', replaces: 'h' }])])
    assert.throws(() => parsePolicy(bad), JSON.stringify(bad))
  assert.doesNotThrow(() => parsePolicy(parts({})))
  assert.doesNotThrow(() => parsePolicy(skills([{ name: 'x', action: 'stub', text: 'a line', replaces: 'h' }])))
  assert.doesNotThrow(() => parsePolicy(tools({ claude: [{ name: 'x', action: 'defer' }], codex: [] })))
  // Every key is listed, [] for a kind not trimmed or no summaries.
  assert.throws(() => parsePolicy({}), /conversation_shaver_rules is missing/)
  const { reasoning: _, ...noReasoning } = full()
  assert.throws(() => parsePolicy({ conversation_shaver_rules: noReasoning }), /needs reasoning \(\[\] to trim none\)/)
  const { user_and_assistant_text: __, ...noText } = full()
  assert.throws(() => parsePolicy({ conversation_shaver_rules: noText }), /needs user_and_assistant_text \(\[\] for no summaries\)/)
  const forced = (v: unknown) => ({ ...parts({}), before_autocompact_rules: v })
  const trimRule = (within: unknown, saves: unknown) => ({ action: 'trim', eligible_within: within, if_saves_at_least: saves })
  for (const bad of [true, 20_000, '0 tokens', '20000', '20k tokens', '1.5 tokens', '-1 tokens', '10%']) {
    assert.throws(() => parsePolicy(forced([trimRule(bad, '20000 tokens')])), JSON.stringify(bad))
    assert.throws(() => parsePolicy(forced([trimRule('20000 tokens', bad)])), JSON.stringify(bad))
  }
  for (const bad of ['20000 tokens', true, {}, [{}], [{ action: 'trim', eligible_within: '20000 tokens' }], [{ ...trimRule('20000 tokens', '1 token'), action: 'drop' }], [{ ...trimRule('20000 tokens', '1 token'), margin: '1 token' }], [trimRule('20000 tokens', '1 token'), trimRule('5000 tokens', '1 token')]])
    assert.throws(() => parsePolicy(forced(bad)), JSON.stringify(bad))
  assert.throws(() => parsePolicy({ ...parts({}), before_autocompact_rules_margin: '20000 tokens' }), /unknown key/)
  assert.doesNotThrow(() => parsePolicy(forced([])))
  assert.deepEqual(forcedTrimOf(forced([trimRule('20000 tokens', '1 token')])), { proximity: 20_000, saves: 1 })
  assert.equal(forcedTrimOf(forced([])), undefined)
  assert.equal(forcedTrimOf({}), undefined)
})

test('an older force_trim_before_autocompact is read as the one before_autocompact_rules rule, in its place', () => {
  const stock = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'policy.stock.json'), 'utf8'))
  const older = (f: object) => ({ force_trim_before_autocompact: f, ...stock })
  const now = (saves: string) => [{ action: 'trim', eligible_within: '20000 tokens', if_saves_at_least: saves }]
  // Its saving was the proximity when left out.
  assert.deepEqual(policyNow(older({ on_proximity_to_autocompact: '20000 tokens' })).before_autocompact_rules, now('20000 tokens'))
  assert.deepEqual(policyNow(older({ on_proximity_to_autocompact: '20000 tokens', if_trim_saves_at_least: '1 token' })).before_autocompact_rules, now('1 token'))
  // A file is rewritten so, keeping the key's place, the old text beside it.
  const dir = mkdtempSync(path.join(tmpdir(), 'shaver-'))
  const file = path.join(dir, 'policy.json')
  writeFileSync(file, JSON.stringify(older({ on_proximity_to_autocompact: '20000 tokens' })))
  loadPolicy(file)
  const written = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(Object.keys(written)[0], 'before_autocompact_rules')
  assert.deepEqual(written.before_autocompact_rules, now('20000 tokens'))
  assert.ok(!('force_trim_before_autocompact' in written))
  assert.ok('force_trim_before_autocompact' in JSON.parse(readFileSync(`${file}.old`, 'utf8')))
})

test('a policy in an older form is put in the current one, and one in the current form is left', () => {
  const older = { tool: [{ on: 'step', wait: 4, action: 'drop' }], tools_not_deferred: ['Bash'], skill_list: [{ match: 'x-*', action: 'drop' }], summary_threshold_tokens: 20000, memoir_threshold_tokens: 15000 }
  assert.deepEqual(upgraded(older), {
    conversation_shaver_rules: { tool: [{ action: 'drop', eligible_after: '4 requests' }], user_and_assistant_text: { summary_threshold_tokens: 20000, memoir_threshold_tokens: 15000 } },
    tool_shaver_rules: { claude: [{ name: 'Bash', action: 'keep' }, { name: '*', action: 'defer' }] },
    skill_shaver_rules: [{ name: 'x-*', action: 'drop' }],
  })
  assert.equal(upgraded(policy), undefined)
  assert.equal(upgraded({}), undefined)
  const timed = { conversation_shaver_rules: { skill: [{ on: 'turn', wait: 2, action: 'stub' }, { action: 'drop', eligible_after: '9 requests' }], user_and_assistant_text: { summary_threshold_tokens: 5 } }, tool_shaver_rules: {} }
  assert.deepEqual(upgraded(timed), { conversation_shaver_rules: { skill: [{ action: 'stub', eligible_after: '2 turns' }, { action: 'drop', eligible_after: '9 requests' }], user_and_assistant_text: { summary_threshold_tokens: 5 } }, tool_shaver_rules: {} })
  const named = { conversation_shaver_rules: { tool: [{ action: 'drop', eligible_after: '4 requests' }], prompt_and_assistant_text: { summary_threshold_tokens: 5 } } }
  assert.deepEqual(upgraded(named), { conversation_shaver_rules: { tool: [{ action: 'drop', eligible_after: '4 requests' }], user_and_assistant_text: { summary_threshold_tokens: 5 } } })
})

test('part rules under older keys are put under the current ones, each kind with the rules it ran with, and every key listed', () => {
  const [t, s, q, r] = (['1 request', '2 requests', '3 turns', '0 turns'] as const).map((e) => [{ action: 'drop' as const, eligible_after: e }])
  const stubbing = [{ action: 'stub' as const, eligible_after: '1 request' }, ...t]
  const now = (v: object) => policyNow({ conversation_shaver_rules: v }).conversation_shaver_rules
  const text = { summary_threshold_tokens: 15000, memoir_threshold_tokens: 15000 }
  // To 2026-11-22: `tool` for every tool call but skills and tool searches, and
  // a kind without a key, or a threshold left out, untrimmed.
  assert.deepEqual(now({ tool: t, skill: s, tool_search: q, reasoning: r, user_and_assistant_text: text }), full({ ...allCalls(t), skill_calls: s, tool_search_calls: q, reasoning: r, user_and_assistant_text: textAt(15000, 15000) }))
  assert.deepEqual(now({ tool: stubbing, user_and_assistant_text: { summary_threshold_tokens: 15000 } }), full({ ...allCalls(stubbing), user_and_assistant_text: textAt(15000) }))
  // From then: `tool:<kind>`, and a kind of tool call without its own key
  // given the `tool` rules it could be (a tool search, only its drops).
  assert.deepEqual(now({ tool: stubbing, 'tool:file_read': s, 'tool:command': q }), full({ ...allCalls(stubbing), file_read_calls: s, shell_calls: q, skill_calls: stubbing, tool_search_calls: t }))
  assert.deepEqual(now({ tool: t, 'tool:skill': [], 'tool:tool_search': q, 'tool:file_search': s }), full({ ...allCalls(t), tool_search_calls: q }))
  // With no tool-call key at all, as with only thresholds, nothing was trimmed.
  assert.deepEqual(now({ user_and_assistant_text: text }), full({ user_and_assistant_text: textAt(15000, 15000) }))
  assert.deepEqual(now({ reasoning: r }), full({ reasoning: r }))
  // In the current form, the policy is as it was, and a key left out is an error.
  assert.deepEqual(now(full({ shell_calls: t })), full({ shell_calls: t }))
  const { web_calls: _, ...missing } = full()
  assert.throws(() => now(missing), /web_calls/)
})

test('skill rules a session saved in the older form, by match, are read by name, so its list still shortens', () => {
  const saved = [{ match: 'x-*', action: 'drop' }, { name: 'y', action: 'keep' }] as SkillRule[]
  const rules = skillRulesNow(saved)
  assert.deepEqual(rules, [{ name: 'x-*', action: 'drop' }, { name: 'y', action: 'keep' }])
  const body = { messages: [{ role: 'system', content: 'The following skills are available for use with the Skill tool:\n\n- x-a: A thing.\n- y: Why.' }] }
  assert.doesNotThrow(() => shaveSkills(body, rules))
  assert.ok(!body.messages[0].content.includes('x-a'))
})

test('a clock a session saved when requests were steps is read as requests, so trimming holds there', () => {
  const saved = clockNow({ steps: 2, turns: 1 } as Clock)
  assert.deepEqual(saved, { requests: 2, turns: 1 })
  assert.deepEqual(apply(msgs, stubAll, saved), apply(msgs, stubAll, { requests: 2, turns: 1 }))
  assert.deepEqual(clockNow({ requests: 3, turns: 0 }), { requests: 3, turns: 0 })
})

test('loading a policy in an older form rewrites the file in the current one, keeping the old text beside it', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'shaver-'))
  const file = path.join(dir, 'policy.json')
  const older = '{"tool":[{"on":"step","wait":4,"action":"drop"}],"tool_list":{"claude":[{"name":"*","defer":true}]},"summary_threshold_tokens":20000}'
  writeFileSync(file, older)
  const loaded = loadPolicy(file)
  assert.deepEqual(loaded, { conversation_shaver_rules: full({ ...allCalls([{ action: 'drop', eligible_after: '4 requests' }]), user_and_assistant_text: textAt(15000, 15000) }), tool_shaver_rules: { claude: [{ name: '*', action: 'defer' }] } })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), loaded)
  assert.equal(readFileSync(`${file}.old`, 'utf8'), older)
  assert.deepEqual(loadPolicy(file), loaded)
})

test('a policy file with the thresholds object is rewritten with rules, caught up once with the defaults made since; a logged policy is only rewritten', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'shaver-'))
  const file = path.join(dir, 'policy.json')
  const turnEnd = [{ action: 'drop', eligible_after: '0 turns' }]
  const caughtUp = [...turnEnd, { action: 'drop', eligible_after: '20000 tokens' }]
  const policyOf = (text: unknown, reasoning: object[] = []) => ({ conversation_shaver_rules: full({ shell_calls: [{ action: 'drop', eligible_after: '4 requests' }], reasoning, user_and_assistant_text: text }) })
  const load = (v: object) => (rmSync(`${file}.old`, { force: true }), writeFileSync(file, JSON.stringify(v)), loadPolicy(file))
  for (const [had, now] of [
    // No memoir threshold: the default's, and a summary threshold of 20000
    // the default's 15000 (the shim from 2026-10-25).
    [{ summary_threshold_tokens: 20000 }, textAt(15000, 15000)],
    [{ summary_threshold_tokens: 12000 }, textAt(12000, 15000)],
    // The default from 2026-10-25 to 2026-11-07.
    [{ summary_threshold_tokens: 20000, memoir_threshold_tokens: 15000 }, textAt(15000, 15000)],
    // Set apart from the defaults, or off: only rewritten.
    [{ summary_threshold_tokens: 20000, memoir_threshold_tokens: 9000 }, textAt(20000, 9000)],
    [{ summary_threshold_tokens: 20000, memoir_threshold_tokens: 'never' }, textAt(20000)],
    [{ summary_threshold_tokens: 'never', memoir_threshold_tokens: 'never' }, []],
    [{}, []],
  ] as const) {
    assert.deepEqual(load(policyOf(had)), policyOf(now))
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), policyOf(now))
    assert.deepEqual(JSON.parse(readFileSync(`${file}.old`, 'utf8')), policyOf(had))
  }
  // Reasoning dropped only at the end of a turn, the default before
  // 2026-11-04, is also dropped after 20000 tokens; other reasoning rules stay.
  const text = { summary_threshold_tokens: 15000, memoir_threshold_tokens: 15000 }
  assert.deepEqual(load(policyOf(text, turnEnd)), policyOf(textAt(15000, 15000), caughtUp))
  assert.deepEqual(load(policyOf(text, [{ action: 'drop', eligible_after: '0 turn' }])).conversation_shaver_rules!.reasoning, [{ action: 'drop', eligible_after: '0 turn' }, caughtUp[1]])
  for (const reasoning of [[], [{ action: 'drop', eligible_after: '1 turn' }], [...turnEnd, { action: 'drop', eligible_after: '5000 tokens' }]])
    assert.deepEqual(load(policyOf(text, reasoning)), policyOf(textAt(15000, 15000), reasoning))
  // Once only: with rules, the file is the user's. The token rule taken out
  // stays out, and the file isn't rewritten.
  assert.deepEqual(load(policyOf(textAt(15000, 15000), turnEnd)), policyOf(textAt(15000, 15000), turnEnd))
  assert.equal(existsSync(`${file}.old`), false)
  // A policy saved in the logs is read as it ran: rewritten, not caught up.
  const logged = { conversation_shaver_rules: { tool: [{ action: 'drop', eligible_after: '4 requests' }], reasoning: turnEnd, user_and_assistant_text: { summary_threshold_tokens: 20000, memoir_threshold_tokens: 15000 } } }
  assert.deepEqual(policyNow(logged).conversation_shaver_rules!.user_and_assistant_text, textAt(20000, 15000))
  assert.deepEqual(policyNow(logged).conversation_shaver_rules!.reasoning, turnEnd)
  assert.throws(() => policyNow({ conversation_shaver_rules: { tool: [], user_and_assistant_text: { summary_threshold_tokens: 'off' } } }), /bad user_and_assistant_text rule/)
  assert.throws(() => policyNow({ conversation_shaver_rules: { tool: [], user_and_assistant_text: { other: 1 } } }), /unknown user_and_assistant_text key other/)
})

test('summary and memoir rules give their token counts, none without a rule', () => {
  const text = (rs: object[]) => parsePolicy({ conversation_shaver_rules: full({ user_and_assistant_text: rs }) })
  assert.deepEqual(textRules(text([])), { summary: undefined, memoir: undefined })
  assert.deepEqual(textRules(text(textAt(15000))), { summary: 15000, memoir: undefined })
  assert.deepEqual(textRules(text([...textAt(undefined, 9000), ...textAt(12000)])), { summary: 12000, memoir: 9000 })
})

test('a rewritten policy reads back every setting as it was, plain values included', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'shaver-'))
  const file = path.join(dir, 'policy.json')
  const now = {
    ...JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'policy.stock.json'), 'utf8')),
    before_autocompact_rules: [{ action: 'trim', eligible_within: '20000 tokens', if_saves_at_least: '20000 tokens' }],
  }
  // The same rules under the keys before 2026-11-25.
  const c = now.conversation_shaver_rules
  const older = { tool: c.other_tool_calls, 'tool:file_read': c.file_read_calls, 'tool:file_edit': c.file_edit_calls, 'tool:command': c.shell_calls, 'tool:web': c.web_calls, 'tool:skill': c.skill_calls, 'tool:tool_search': c.tool_search_calls, reasoning: c.reasoning, user_and_assistant_text: c.user_and_assistant_text }
  writeFileSync(file, JSON.stringify({ ...now, conversation_shaver_rules: older }))
  loadPolicy(file)
  assert.notEqual(readFileSync(file, 'utf8'), readFileSync(`${file}.old`, 'utf8'))
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), now)
})

// A folder with the repo's stock policy and `files` (layer: contents) beside it.
const stockText = readFileSync(path.join(import.meta.dirname, '..', 'policy.stock.json'), 'utf8')
const stockPolicy = JSON.parse(stockText)
const layers = (files: Record<string, unknown> = {}) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'shaver-'))
  writeFileSync(path.join(dir, 'policy.stock.json'), stockText)
  for (const [name, v] of Object.entries(files)) writeFileSync(path.join(dir, name), typeof v === 'string' ? v : JSON.stringify(v))
  return dir
}
const fileIn = (dir: string, name: string) => readFileSync(path.join(dir, name), 'utf8')
const readIn = (dir: string, name: string) => JSON.parse(fileIn(dir, name))
const trimAt = (n: string) => [{ action: 'trim', eligible_within: n, if_saves_at_least: n }]

test('policy layers merge objects key by key at any depth, and a list replaces the ones below it whole', () => {
  const merged = mergedPolicy({ a: { x: [1, 2], y: [3] }, b: [4], c: { d: { e: [5] } } }, { a: { x: [9] }, b: [], c: { d: { f: [6] } }, g: [7] })
  assert.deepEqual(merged, { a: { x: [9], y: [3] }, b: [], c: { d: { e: [5], f: [6] } }, g: [7] })
  const read = [{ action: 'stub', eligible_after: '1 request' }]
  const dir = layers({
    'policy.org.json': { conversation_shaver_rules: { shell_calls: read, reasoning: [] }, before_autocompact_rules: trimAt('9000 tokens'), tool_shaver_rules: { codex: [{ name: '*', action: 'defer' }] } },
    'policy.local.json': { conversation_shaver_rules: { shell_calls: [] }, tool_shaver_rules: { claude: [{ name: 'x', action: 'keep' }] } },
  })
  const { policy: p, from } = layeredPolicy(dir)!
  const c = p.conversation_shaver_rules!
  assert.deepEqual(c.shell_calls, [])
  assert.deepEqual(c.reasoning, [])
  assert.deepEqual(c.file_read_calls, stockPolicy.conversation_shaver_rules.file_read_calls)
  assert.deepEqual(p.before_autocompact_rules, trimAt('9000 tokens'))
  assert.deepEqual(p.tool_shaver_rules, { claude: [{ name: 'x', action: 'keep' }], codex: [{ name: '*', action: 'defer' }] })
  assert.deepEqual(from, {
    conversation_shaver_rules: { ...Object.fromEntries(Object.keys(c).map((k) => [k, 'stock'])), shell_calls: 'local', reasoning: 'org' },
    tool_shaver_rules: { claude: 'local', codex: 'org' },
    skill_shaver_rules: 'stock',
    log_step_events: 'stock',
    before_autocompact_rules: 'org',
  })
})

test('shaver policy marks each list line with the layer it came from', () => {
  const dir = layers({ 'policy.local.json': { conversation_shaver_rules: { reasoning: [] }, skill_shaver_rules: [{ name: 'a', action: 'drop' }, { name: 'b', action: 'drop' }] } })
  const { policy: p, from } = layeredPolicy(dir)!
  const shown = shownPolicy(p, from)
  assert.deepEqual(JSON.parse(shown.replace(/^\[[LOS]\] |^    /gm, '')), p)
  const lines = shown.split('\n')
  assert.ok(lines.includes('[L]     "reasoning": [],'))
  assert.ok(lines.includes('[S]     "file_read_calls": ['))
  assert.ok(lines.includes('[S]       { "action": "drop", "eligible_after": "4 requests" },'))
  assert.ok(lines.includes('[L]   "skill_shaver_rules": ['))
  assert.ok(lines.includes('[L]     { "name": "b", "action": "drop" }'))
  assert.ok(lines.includes('[L]   ],'))
  assert.ok(lines.includes('[S]   "log_step_events": false'))
  assert.ok(lines.includes('      "conversation_shaver_rules": {'))
  assert.equal(lines[0], '    {')
})

test('a bad org layer is left out with its reason, and a stock policy missing a kind stops loading', () => {
  const bad = layeredPolicy(layers({ 'policy.org.json': { conversation_shaver_rules: { shell_calls: [{ action: 'nuke', eligible_after: '1 turn' }] } } }))!
  assert.deepEqual(bad.unread.map((u) => u.file), ['policy.org.json'])
  assert.match(bad.unread[0].reason, /^bad shell_calls rule/)
  const noReasoning = structuredClone(stockPolicy)
  delete noReasoning.conversation_shaver_rules.reasoning
  const dir = layers()
  writeFileSync(path.join(dir, 'policy.stock.json'), JSON.stringify(noReasoning))
  assert.throws(() => layeredPolicy(dir), /merged from policy\.stock\.json: policy: conversation_shaver_rules needs reasoning/)
})

test("a policy file that can't be read is left out and named, and the others run", () => {
  const stockOnly = layeredPolicy(layers())!
  assert.deepEqual([stockOnly.used, stockOnly.unread, unreadWarning('/none', stockOnly)], [['policy.stock.json'], [], undefined])
  const future = { conversation_shaver_rules: { future_calls: [] } }
  for (const [text, reason] of [
    ['{ nope', /^Expected property name/],
    [future, /^unknown part kind future_calls$/],
  ] as const) {
    const dir = layers({ 'policy.local.json': text })
    const before = fileIn(dir, 'policy.local.json')
    const got = layeredPolicy(dir)!
    assert.deepEqual([got.policy, got.from, got.used], [stockOnly.policy, stockOnly.from, ['policy.stock.json']])
    assert.deepEqual(got.unread.map((u) => u.file), ['policy.local.json'])
    assert.match(got.unread[0].reason, reason)
    assert.equal(fileIn(dir, 'policy.local.json'), before)
  }
  // An org file still runs under a local one left out, and a .old is offered.
  let dir = layers({ 'policy.org.json': { conversation_shaver_rules: { reasoning: [] } }, 'policy.local.json': future, 'policy.local.json.old': '{}' })
  let got = layeredPolicy(dir)!
  assert.deepEqual(got.policy.conversation_shaver_rules!.reasoning, [])
  assert.equal(
    unreadWarning(dir, got),
    'Cannot read policy.local.json (unknown part kind future_calls), so running on policy.org.json and policy.stock.json alone. Fix the error, or try restoring the .old backup, then restart shaver.',
  )
  // Both left out: each named, with stock alone running.
  dir = layers({ 'policy.org.json': future, 'policy.local.json': '{ nope' })
  got = layeredPolicy(dir)!
  assert.deepEqual([got.policy, got.used, got.unread.map((u) => u.file)], [stockOnly.policy, ['policy.stock.json'], ['policy.org.json', 'policy.local.json']])
  assert.match(unreadWarning(dir, got)!, /^Cannot read policy\.org\.json \(unknown part kind future_calls\) or policy\.local\.json \(Expected .*\), so running on policy\.stock\.json alone\. Fix the errors, then restart shaver\.$/)
  // An org file left out, and a local one that reads over stock alone.
  dir = layers({ 'policy.org.json': '{ nope', 'policy.local.json': { conversation_shaver_rules: { reasoning: [] } } })
  got = layeredPolicy(dir)!
  assert.deepEqual([got.policy.conversation_shaver_rules!.reasoning, got.used], [[], ['policy.local.json', 'policy.stock.json']])
})

test('the local policy is made empty when there is none, and a layer is never rewritten', () => {
  const dir = layers()
  settleLocalPolicy(dir)
  assert.equal(fileIn(dir, 'policy.local.json'), '{}\n')
  assert.deepEqual(layeredPolicy(dir)!.policy, stockPolicy)
  const own = '{"conversation_shaver_rules": {"reasoning": []}}'
  writeFileSync(path.join(dir, 'policy.local.json'), own)
  settleLocalPolicy(dir)
  assert.equal(fileIn(dir, 'policy.local.json'), own)
  assert.ok(!existsSync(path.join(dir, 'policy.local.json.old')))
})

// BACKCOMPAT(2026-12-02): tests localLayerOf's shim (policy.ts). Remove with it.
test('a local policy written whole becomes what differs from the layers below, keeping its old text, once', () => {
  // A copy of the stock policy becomes empty.
  const copy = layers({ 'policy.local.json': stockText })
  settleLocalPolicy(copy)
  assert.equal(fileIn(copy, 'policy.local.json'), '{}\n')
  assert.equal(fileIn(copy, 'policy.local.json.old'), stockText)
  // One with changes keeps only them; a list it left out was none, so it's [].
  const own = structuredClone(stockPolicy)
  own.conversation_shaver_rules.reasoning = [{ action: 'drop', eligible_after: '1 turn' }]
  own.tool_shaver_rules = { claude: [{ name: 'Bash', action: 'keep' }, { name: '*', action: 'defer' }] }
  delete own.skill_shaver_rules
  const org = { skill_shaver_rules: [{ name: 'x', action: 'drop' }], before_autocompact_rules: trimAt('20000 tokens') }
  const dir = layers({ 'policy.org.json': org, 'policy.local.json': own })
  const before = layeredPolicy(dir)!.policy
  settleLocalPolicy(dir)
  assert.deepEqual(readIn(dir, 'policy.local.json'), {
    conversation_shaver_rules: { reasoning: own.conversation_shaver_rules.reasoning },
    tool_shaver_rules: own.tool_shaver_rules,
    skill_shaver_rules: [],
    before_autocompact_rules: [],
  })
  assert.deepEqual(layeredPolicy(dir)!.policy, before)
  assert.deepEqual(layeredPolicy(dir)!.policy, { ...own, conversation_shaver_rules: own.conversation_shaver_rules, skill_shaver_rules: [], before_autocompact_rules: [] })
  // Read as a layer from then on: settling again changes nothing, .old included.
  const [text, old] = [fileIn(dir, 'policy.local.json'), fileIn(dir, 'policy.local.json.old')]
  settleLocalPolicy(dir)
  assert.equal(fileIn(dir, 'policy.local.json'), text)
  assert.equal(fileIn(dir, 'policy.local.json.old'), old)
  // One in an older form is upgraded first, its forced trim kept.
  const older = { ...stockPolicy, force_trim_before_autocompact: { on_proximity_to_autocompact: '30000 tokens' } }
  const up = layers({ 'policy.local.json': older })
  settleLocalPolicy(up)
  assert.deepEqual(readIn(up, 'policy.local.json'), { before_autocompact_rules: trimAt('30000 tokens') })
})

// BACKCOMPAT(2026-12-01): tests settleLocalPolicy's shim for policy.json (policy.ts). Remove with it.
test('an old policy.json becomes policy.local.json as a layer, itself kept as .old, and never replaces one', () => {
  // As c7bbb59 wrote one: the thresholds as an object, the forced trim as one.
  const c7 = {
    ...stockPolicy,
    conversation_shaver_rules: { ...stockPolicy.conversation_shaver_rules, user_and_assistant_text: { summary_threshold_tokens: 15000, memoir_threshold_tokens: 15000 } },
    force_trim_before_autocompact: { on_proximity_to_autocompact: '20000 tokens', if_trim_saves_at_least: '20000 tokens' },
  }
  const text = JSON.stringify(c7, null, 2)
  const dir = layers({ 'policy.json': text, 'policy.json.old': '{"b":1}' })
  assert.deepEqual(layeredPolicy(dir)!.policy, { ...stockPolicy, before_autocompact_rules: trimAt('20000 tokens') })
  settleLocalPolicy(dir)
  assert.deepEqual(readIn(dir, 'policy.local.json'), { before_autocompact_rules: trimAt('20000 tokens') })
  assert.equal(fileIn(dir, 'policy.local.json.old'), text)
  assert.ok(!existsSync(path.join(dir, 'policy.json')))
  assert.equal(fileIn(dir, 'policy.json.old'), '{"b":1}')
  // A policy.json read whole even where it would read as a layer: {} trimmed nothing.
  const empty = layers({ 'policy.json': '{}' })
  settleLocalPolicy(empty)
  const none = layeredPolicy(empty)!.policy
  assert.ok(Object.values(none.conversation_shaver_rules!).every((rs) => Array.isArray(rs) && !rs.length))
  // Once there is a policy.local.json, a policy.json is left alone.
  writeFileSync(path.join(empty, 'policy.json'), text)
  settleLocalPolicy(empty)
  assert.ok(existsSync(path.join(empty, 'policy.json')))
})

test('with no rules, requests pass through', () => {
  const a = apply(msgs, {}, { requests: 5, turns: 2 })
  assert.deepEqual(a.msgs, msgs)
  assert.equal(a.treated.size, 0)
})

test('trimming ends where the furthest rule reaches', () => {
  const p: PartRules = allCalls([{ action: 'stub', eligible_after: '1 request' }])
  assert.deepEqual(trimmedEnd(msgs, p, { requests: 2, turns: 0 }), { tools: 3, reasoning: 0 })
  // Held to the 5 completed requests and 2 turns.
  assert.deepEqual(trimmedEnd(msgs, { ...committed, ...stubAll }, { requests: 9, turns: 9 }), { tools: 13, reasoning: 10 })
})

test('a token rule keeps the latest tokens of its kind in completed requests, and is due to what is older', () => {
  // Each thinking block signed apart, billing a recorded 1000 tokens.
  let n = 0
  const signed = msgs.map((m) => (typeof m.content === 'string' ? m : { ...m, content: m.content.map((b) => (b.type === 'thinking' ? { ...b, signature: `sig${n++}` } : b)) }))
  const thinking = new Map(Array.from({ length: n }, (_, i) => [hash(`sig${i}`), 1000]))
  const p: PartRules = { reasoning: [{ action: 'drop', eligible_after: '2500 tokens' }] }
  assert.deepEqual(afterOf(p.reasoning![0]), { on: 'token', wait: 2500 })
  // Held to 5 completed requests: thinking at 1, 3, 6, 8 and 11 is in them, and
  // what follows 1 and 3 holds over 2500 tokens; 13 is in the current request.
  const a = apply(signed, p, { requests: 9, turns: 9 }, undefined, thinking)
  assert.deepEqual(counts(a), { 'reasoning:drop': 2 })
  assert.deepEqual(a.msgs[3].content, [{ type: 'text', text: 'answer 1' }])
  assert.deepEqual(a.msgs.slice(4), signed.slice(4))
  // Trimming ends where request 2, the latest dropped from, ends, as a request rule's would.
  const end = trimmedEnd(signed, p, { requests: 9, turns: 9 }, undefined, thinking)
  assert.deepEqual(end, trimmedEnd(signed, { reasoning: [{ action: 'drop', eligible_after: '3 requests' }] }, { requests: 9, turns: 9 }))
  assert.deepEqual(end, { tools: 0, reasoning: 6 })
  // Without the recorded counts, each block is too small to reach the limit.
  assert.equal(apply(msgs, p, { requests: 9, turns: 9 }).treated.size, 0)
  // Earlier, fewer completed requests follow, so less is due: at 3, thinking
  // at 3 and 6 follows 1's, 2000 tokens; at 4, 8's too.
  assert.equal(apply(signed, p, { requests: 3, turns: 1 }, undefined, thinking).treated.size, 0)
  assert.deepEqual(counts(apply(signed, p, { requests: 4, turns: 1 }, undefined, thinking)), { 'reasoning:drop': 1 })
})

test("a tool call is sized for token rules by its recorded count, where there's one", () => {
  const p: PartRules = allCalls([{ action: 'stub', eligible_after: '5000 tokens' }])
  // Estimated at about 1950 tokens each, the calls after the Write hold too
  // little to make it due.
  assert.equal(apply(msgs, p, { requests: 9, turns: 9 }).treated.size, 0)
  // Recorded at 6000, the ls call makes both before it due.
  const a = apply(msgs, p, { requests: 9, turns: 9 }, undefined, new Map([['call:toolu_3', 6000]]))
  assert.deepEqual([...a.treated.keys()], ['toolu_1', 'toolu_2'])
})

test('stubs completed requests and drops completed turns\' thinking, never the latest', () => {
  const s = apply(msgs, stubAll, { requests: 9, turns: 5 }) // held to 5 requests, 2 turns
  // The current turn's result too: its request is completed.
  assert.deepEqual(counts(s), { 'tool:stub': 3, 'reasoning:drop': 4 })
  const r = s.msgs[2].content as any[]
  assert.equal(r[0].content, stub(5000))
  assert.deepEqual(r[0].cache_control, { type: 'ephemeral' })
  assert.equal((s.msgs[1].content as any[])[0].input.content, stub(5000))
  assert.equal((s.msgs[12].content as any[])[0].content, stub(5000))
  assert.deepEqual(s.msgs.slice(13), msgs.slice(13))
})

test('dropping removes calls with their results, and messages left empty', () => {
  const plain = plainAnswers(msgs)
  const s = apply(plain, allCalls(dropAll.other_tool_calls!), { requests: 1, turns: 0 })
  assert.deepEqual(counts(s), { 'tool:drop': 1 })
  // The call's message keeps its thinking; the result's message goes.
  assert.deepEqual(s.msgs[1].content, [{ type: 'thinking', thinking: 'hm', signature: 'sig' }])
  assert.deepEqual(s.msgs.slice(2), plain.slice(3))
  assert.deepEqual(s.origin.slice(0, 3), [0, 1, 3])
  // With its thinking dropped too, the call's message goes as well. The
  // current turn keeps its thinking, and the latest request its call.
  const all = apply(msgs, dropAll, { requests: 9, turns: 5 })
  assert.deepEqual(counts(all), { 'reasoning:drop': 4, 'tool:drop': 3 })
  assert.deepEqual(all.origin, [0, 3, 4, 5, 8, 9, 10, 11, 13, 14])
  assert.deepEqual(all.msgs[7].content, [{ type: 'thinking', thinking: 'hm', signature: 'sig' }])
  assert.equal(all.msgs.some((m) => typeof m.content !== 'string' && m.content.some((b) => b.type === 'tool_result')), false)
  assert.deepEqual(all.msgs.slice(8), msgs.slice(13))
})

test('a pair whose drop would leave a system message after an assistant one is stubbed, not dropped', () => {
  const sys: ApiMsg[] = [...msgs.slice(0, 3), { role: 'system', content: 'reminder' }, ...msgs.slice(3)]
  const c: Clock = { requests: 1, turns: 0 }
  // The call's message keeps its thinking, which the system message would
  // follow. A policy with no stub rule stubs it all the same.
  for (const rules of [dropAll.other_tool_calls!, [...stubAll.other_tool_calls!, ...dropAll.other_tool_calls!]]) {
    const s = apply(sys, allCalls(rules), c)
    assert.deepEqual(counts(s), { 'tool:stub': 1 })
    assert.deepEqual(s.origin, sys.map((_, i) => i))
  }
  // With its thinking dropped too, the call's message goes, and the system
  // message follows the prompt.
  const both = apply(sys, dropAll, { requests: 1, turns: 1 })
  assert.deepEqual(counts(both), { 'reasoning:drop': 2, 'tool:drop': 1 })
  assert.deepEqual(both.origin.slice(0, 3), [0, 3, 4])
})

// The API joins assistant messages side by side and, on some routes, refuses
// thinking straight after thinking in what that makes, in any turn (DESIGN.md,
// "The API constrains what can go"); every other shape below it takes.
test('once the API refuses thinking joined to thinking, a call whose drop would join them is stubbed, and only that one', () => {
  const think = (t: string) => ({ type: 'thinking', thinking: t, signature: 'sig' })
  const step = (n: number, lead: object[]): ApiMsg[] => [
    { role: 'assistant', content: [...lead, { type: 'tool_use', id: `toolu_${n}`, name: 'Bash', input: { command: 'ls' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${n}`, content: long }] },
  ]
  // A tool loop, as Claude Code sends one: thinking alone before a call, then
  // thinking and text, then text alone, then thinking again, then an answer.
  const convo: ApiMsg[] = [
    { role: 'user', content: 'prompt' },
    ...step(1, [think('a')]),
    ...step(2, [think('b'), { type: 'text', text: 'looking' }]),
    ...step(3, [{ type: 'text', text: 'still looking' }]),
    ...step(4, [think('d')]),
    { role: 'assistant', content: [think('e'), { type: 'text', text: 'done' }] },
  ]
  const dropping = allCalls(dropAll.other_tool_calls!)
  // Until a refusal, every due call goes.
  assert.deepEqual(counts(apply(convo, dropping, { requests: 4, turns: 0 })), { 'tool:drop': 4 })
  const s = apply(convo, dropping, { requests: 4, turns: 0 }, undefined, undefined, true)
  // Call 1 leaves thinking before call 2's, and call 4 before the answer's:
  // both stubbed. Call 2 leaves text before 3's; call 3 leaves text before 4's
  // thinking: both go.
  assert.deepEqual(counts(s), { 'tool:stub': 2, 'tool:drop': 2 })
  const ids = s.msgs.flatMap((m) => blocks(m)).filter((b) => b.type === 'tool_use').map((b) => b.id)
  assert.deepEqual(ids, ['toolu_1', 'toolu_4'])
  // No assistant message ending in thinking sits before one that starts with it.
  s.msgs.forEach((m, j) => {
    const next = s.msgs[j + 1]
    if (m.role === 'assistant' && next?.role === 'assistant') assert.ok(blocks(m).at(-1)?.type !== 'thinking' || blocks(next)[0]?.type !== 'thinking', `messages ${j} and ${j + 1}`)
  })
  // With the thinking dropped as well, every call goes whole, as before.
  const both = apply([...convo, { role: 'user', content: 'next' }, { role: 'assistant', content: 'ok' }], { ...dropping, reasoning: [{ action: 'drop', eligible_after: '0 turns' }] }, { requests: 5, turns: 1 }, undefined, undefined, true)
  assert.equal(counts(both)['tool:drop'], 4)
})

test('of two pairs before a system message, one is kept so that it follows a user message', () => {
  // A response with text and a call, then a call alone, then a system message.
  // Dropping both leaves the system message after the text, so the second
  // pair, the one beside it, is kept and stubbed; the first still goes, its
  // text staying.
  const call = (n: number, text?: string): ApiMsg[] => [
    { role: 'assistant', content: [...(text ? [{ type: 'text', text }] : []), { type: 'tool_use', id: `toolu_${n}`, name: 'Bash', input: { command: 'ls' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${n}`, content: long }] },
  ]
  const convo: ApiMsg[] = [{ role: 'user', content: 'prompt' }, ...call(1, 'looking'), ...call(2), { role: 'system', content: 'reminder' }, ...call(3), { role: 'assistant', content: 'done' }]
  const s = apply(convo, allCalls(dropAll.other_tool_calls!), { requests: 2, turns: 0 })
  assert.deepEqual(counts(s), { 'tool:drop': 1, 'tool:stub': 1 })
  assert.equal((s.msgs[3].content as any[])[0].content, stub(long.length))
  assert.deepEqual(s.origin, [0, 1, 3, 4, 5, 6, 7, 8])
  assert.deepEqual(s.msgs[1].content, [{ type: 'text', text: 'looking' }])
})

test('a tool search is its own kind, dropped by its own rules', () => {
  const convo = plainAnswers([1, 2, 3].flatMap((n) => turn(n, n === 1 ? 'ToolSearch' : 'Bash', { query: 'select:CronList' })))
  const p: PartRules = { ...allCalls([{ action: 'drop', eligible_after: '0 requests' }]), tool_search_calls: [{ action: 'drop', eligible_after: '1 turn' }] }
  const kept = apply(convo, p, { requests: 5, turns: 1 })
  assert.deepEqual(counts(kept), { 'tool:drop': 2 })
  assert.ok(kept.msgs.some((m) => typeof m.content !== 'string' && m.content.some((b) => b.tool_use_id === 'toolu_1')))
  assert.deepEqual(counts(apply(convo, p, { requests: 5, turns: 2 })), { 'tool:drop': 2, 'tool_search:drop': 1 })
})

test("a kind's rules are its key's alone: other_tool_calls' don't reach a tool search", () => {
  const convo = plainAnswers([1, 2, 3].flatMap((n) => turn(n, n === 1 ? 'ToolSearch' : 'Bash', { query: 'select:CronList' })))
  const drop: Rules = [{ action: 'drop', eligible_after: '0 requests' }]
  assert.deepEqual(counts(apply(convo, { other_tool_calls: drop, shell_calls: drop }, { requests: 5, turns: 2 })), { 'tool:drop': 2 })
  assert.deepEqual(counts(apply(convo, { ...full({ ...allCalls(drop), tool_search_calls: [] }) } as PartRules, { requests: 5, turns: 2 })), { 'tool:drop': 2 })
  // A tool search has no stub.
  assert.throws(() => parsePolicy({ conversation_shaver_rules: full({ tool_search_calls: [{ action: 'stub', eligible_after: '1 turn' }] }) }), /bad tool_search_calls rule/)
})

test('a call in the file_read, file_edit, command or web group is that kind, trimmed by its own rules', () => {
  const calls: [string, object][] = [['Read', { file_path: 'a.ts' }], ['Bash', { command: 'sed -n 1,9p a.ts' }], ['Bash', { command: 'npm test' }], ['Bash', { command: 'grep -n x a.ts' }], ['WebFetch', { url: 'u' }], ['Edit', { file_path: 'a.ts', old_string: 'a', new_string: 'b' }], ['CronList', {}]]
  const convo = plainAnswers(calls.flatMap(([name, input], i) => turn(i + 1, name, input)))
  const later: Rules = [{ action: 'drop', eligible_after: '1 turn' }]
  const p: PartRules = { ...allCalls([{ action: 'drop', eligible_after: '0 requests' }]), file_read_calls: later, shell_calls: later, web_calls: later }
  assert.deepEqual(byKind(apply(convo, p, { requests: 20, turns: 1 })), { 'file_edit:drop': 1, 'tool:drop': 1 })
  assert.deepEqual(byKind(apply(convo, p, { requests: 20, turns: 6 })), { 'file_read:drop': 2, 'command:drop': 2, 'file_edit:drop': 1, 'web:drop': 1, 'tool:drop': 1 })
  assert.deepEqual(byKind(apply(convo, allCalls([{ action: 'stub', eligible_after: '0 requests' }]), { requests: 20, turns: 6 })), { 'file_read:stub': 2, 'command:stub': 2, 'file_edit:stub': 1, 'web:stub': 1, 'tool:stub': 1 })
})

test('a rule timed by `after` is written as `eligible_after`, and `after` is refused once loaded', () => {
  const old = { conversation_shaver_rules: { reasoning: [{ action: 'drop', after: '20000 tokens' }] } }
  assert.deepEqual(upgraded(old), { conversation_shaver_rules: { reasoning: [{ action: 'drop', eligible_after: '20000 tokens' }] } })
  assert.throws(() => parsePolicy(old), /bad reasoning rule/)
})

test('a Read sent as system text is a tool call; the rest of its message stays', () => {
  const lines = Array.from({ length: 40 }, (_, i) => `${i + 1}\tline ${i + 1}\n`).join('')
  const read = (f: string, body = lines) => `Called the Read tool with the following input: {"file_path":"${f}"}\nResult of calling the Read tool:\n${body}\n`
  const env = '# Environment\nYou have been invoked in the following environment.'
  const attached: ApiMsg = { role: 'system', content: [{ type: 'text', text: read('a.ts') + read('b.ts') + env, cache_control: { type: 'ephemeral' } }] }
  const convo = [...msgs.slice(0, 3), attached, ...msgs.slice(3)]
  const at = (a: Applied) => a.msgs[a.origin.indexOf(3)]

  const stubbed = apply(convo, stubAll, clockOf(convo))
  assert.deepEqual(stubbed.treated.get('read:3:1'), { kind: 'file_read', action: 'stub' })
  const s = `${stub(Buffer.byteLength(lines))}\n`
  assert.deepEqual(at(stubbed).content, [{ type: 'text', text: read('a.ts', s) + read('b.ts', s) + env, cache_control: { type: 'ephemeral' } }])

  const dropped = apply(convo, dropAll, clockOf(convo))
  assert.deepEqual(blocks(at(dropped)), [{ type: 'text', text: env, cache_control: { type: 'ephemeral' } }])
  // A message holding only Reads goes whole.
  const alone = [...msgs.slice(0, 3), { role: 'system', content: read('a.ts') } as ApiMsg, ...msgs.slice(3)]
  assert.equal(apply(alone, dropAll, clockOf(alone)).origin.includes(3), false)
  // Before the first response, it is the base.
  const base = [msgs[0], { role: 'system', content: read('a.ts') } as ApiMsg, ...msgs.slice(1)]
  assert.equal(apply(base, dropAll, clockOf(base)).msgs[1], base[1])
})

test('a Read sent as a pair of reminders in a user message is a tool call; the rest of its message stays', () => {
  const lines = Array.from({ length: 40 }, (_, i) => `${i + 1}\tline ${i + 1}\n`).join('')
  const call = (f: string) => ({ type: 'text', text: `<system-reminder>\nCalled the Read tool with the following input: {"file_path":"${f}"}\n</system-reminder>\n` })
  const result = (body = lines) => ({ type: 'text', text: `<system-reminder>\nResult of calling the Read tool:\n${body}</system-reminder>\n` })
  const prompt = { type: 'text', text: 'go on' }
  const attached: ApiMsg = { role: 'user', content: [call('a.ts'), result(), call('b.ts'), result(), prompt] }
  const convo = [...msgs.slice(0, 3), { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } as ApiMsg, attached, ...msgs.slice(3)]
  const at = (a: Applied) => a.msgs[a.origin.indexOf(4)]

  const stubbed = apply(convo, stubAll, clockOf(convo))
  assert.deepEqual(stubbed.treated.get('read:4:1'), { kind: 'file_read', action: 'stub' })
  const s = `${stub(Buffer.byteLength(lines))}\n`
  assert.deepEqual(at(stubbed).content, [call('a.ts'), result(s), call('b.ts'), result(s), prompt])

  const dropped = apply(convo, dropAll, clockOf(convo))
  assert.deepEqual(at(dropped).content, [prompt])
})

test('a tool call is stubbed, then dropped, as the conversation goes on', () => {
  // Stub once a request is behind the latest completed one; drop 2 requests later.
  const p: PartRules = allCalls([{ action: 'stub', eligible_after: '1 request' }, { action: 'drop', eligible_after: '3 requests' }])
  const convo = plainAnswers([1, 2, 3, 4].flatMap((n) => turn(n, 'Bash', { command: 'seq 1 3000' })))
  // What the first call's result is in each request, and the completed requests
  // when that changed. Each request is trimmed at the clock it is sent at, or,
  // through the gate on a warm cache, at the applied clock, as the server does.
  const history = (gated: boolean) => {
    const seen: Array<[string, number]> = []
    let applied: Clock = { requests: 0, turns: 0 }
    for (let k = 3; k <= convo.length; k++) {
      const prefix = convo.slice(0, k)
      const clock = clockOf(prefix)
      let sent = apply(prefix, p, clock)
      if (gated) {
        const keep = apply(prefix, p, applied)
        if (gate(keep.msgs, sent.msgs, keep.msgs).advanced) applied = clock
        else sent = keep
      }
      const result = sent.msgs.flatMap((m) => (typeof m.content === 'string' ? [] : m.content)).find((b) => b.tool_use_id === 'toolu_1')
      const now = !result ? 'dropped' : result.content === stub(5000) ? 'stubbed' : result.content === long ? 'whole' : 'other'
      if (seen.at(-1)?.[0] !== now) seen.push([now, clock.requests])
    }
    return seen
  }
  // Its request is 1: stubbed at 2 completed requests, dropped at 4.
  assert.deepEqual(history(false), [['whole', 0], ['stubbed', 2], ['dropped', 4]])
  // The gate may hold each back a while, but both still happen, in order.
  assert.deepEqual(history(true).map(([now]) => now), ['whole', 'stubbed', 'dropped'])
})

test('the gate applies every due transition at once', () => {
  const stubLater: PartRules = { ...allCalls([{ action: 'stub', eligible_after: '1 request' }]), reasoning: committed.reasoning }
  const at = (c: Clock) => apply(msgs, stubLater, c)
  assert.deepEqual(transitions(at({ requests: 0, turns: 0 }), at({ requests: 5, turns: 2 })), { 'file_edit:stub': 1, 'command:stub': 1, 'reasoning:drop': 4 })
  // A clock the gate held back catches up in one batch: a call never sent
  // stubbed goes straight to dropped. One sent stubbed moves on to dropped.
  const p: PartRules = allCalls([{ action: 'stub', eligible_after: '3 requests' }, { action: 'drop', eligible_after: '4 requests' }])
  const plain = plainAnswers(msgs)
  assert.deepEqual(transitions(apply(plain, p, { requests: 0, turns: 0 }), apply(plain, p, { requests: 5, turns: 2 })), { 'file_edit:drop': 1 })
  assert.deepEqual(transitions(apply(plain, p, { requests: 4, turns: 2 }), apply(plain, p, { requests: 5, turns: 2 })), { 'file_edit:drop': 1 })
})

test('a skill goes whole, with its body, once its turn is completed', () => {
  const skill: ApiMsg[] = [
    { role: 'user', content: 'prompt 1' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_s', name: 'Skill', input: { skill: 'claude-api' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_s', content: 'Launching skill: claude-api' }, { type: 'text', text: `Base directory for this skill: /x\n${long}` }] },
    { role: 'assistant', content: [{ type: 'text', text: 'answer 1' }] },
    { role: 'user', content: 'prompt 2' },
    { role: 'assistant', content: [{ type: 'text', text: 'answer 2' }] },
  ]
  const p: PartRules = { skill_calls: [{ action: 'drop', eligible_after: '0 turns' }] }
  const within = skill.slice(0, 4)
  assert.deepEqual(apply(within, p, clockOf(within)).msgs, within)
  const after = apply(skill, p, clockOf(skill))
  assert.deepEqual(counts(after), { 'skill:drop': 1 })
  assert.deepEqual(after.origin, [0, 3, 4, 5])
  // The other tool calls' rules don't reach it.
  assert.deepEqual(apply(skill, allCalls([{ action: 'drop', eligible_after: '0 turns' }]), clockOf(skill)).msgs, skill)
})

test("a skill invoked again goes with Claude Code's note beside its result", () => {
  const skill: ApiMsg[] = [
    { role: 'user', content: 'prompt 1' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_s', name: 'Skill', input: { skill: 'claude-api' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_s', content: 'Launching skill: claude-api' }, { type: 'text', text: '(Re-invocation of /claude-api — the skill instructions were previously loaded.)' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'answer 1' }] },
    { role: 'user', content: 'prompt 2' },
    { role: 'assistant', content: [{ type: 'text', text: 'answer 2' }] },
  ]
  const after = apply(skill, { skill_calls: [{ action: 'drop', eligible_after: '0 turns' }] }, clockOf(skill))
  assert.deepEqual(counts(after), { 'skill:drop': 1 })
  assert.deepEqual(after.origin, [0, 3, 4, 5])
})

test('a stubbed skill keeps its call, result and base directory', () => {
  const body = `Base directory for this skill: /x\n${long}`
  const skill: ApiMsg[] = [
    { role: 'user', content: 'prompt 1' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_s', name: 'Skill', input: { skill: 'claude-api' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_s', content: 'Launching skill: claude-api' }, { type: 'text', text: body }] },
    ...turn(2, 'Bash', { command: 'ls' }),
    ...turn(3, 'Bash', { command: 'ls' }),
  ]
  const p: PartRules = { skill_calls: [{ action: 'stub', eligible_after: '1 request' }, { action: 'drop', eligible_after: '3 requests' }] }
  const stubbed = apply(skill, p, { requests: 2, turns: 0 })
  assert.deepEqual(counts(stubbed), { 'skill:stub': 1 })
  assert.deepEqual(stubbed.msgs[2].content, [skill[2].content[0], { type: 'text', text: `Base directory for this skill: /x\n${stub(long.length)}` }])
  assert.deepEqual(stubbed.origin, skill.map((_, i) => i))
  assert.deepEqual(counts(apply(skill, p, { requests: 4, turns: 0 })), { 'skill:drop': 1 })
})

test('here-document bodies are stubbed, each to its own end line', () => {
  const body = 'line\n'.repeat(20).trimEnd()
  const n = Buffer.byteLength(body)
  assert.equal(stubHeredocs(`cat > a <<'EOF'\n${body}\nEOF\nls`), `cat > a <<'EOF'\n${stub(n)}\nEOF\nls`)
  assert.equal(stubHeredocs(`python3 - <<"PY" && x\n${body}\nPY`), `python3 - <<"PY" && x\n${stub(n)}\nPY`)
  assert.equal(stubHeredocs(`cat <<-END\n${body}\n\t\tEND`), `cat <<-END\n${stub(n)}\n\t\tEND`)
  // Two on one line take their bodies in order.
  assert.equal(stubHeredocs(`f <<A <<B\n${body}\nA\n${body}\nB`), `f <<A <<B\n${stub(n)}\nA\n${stub(n)}\nB`)
  // Only its own word ends a body.
  assert.equal(stubHeredocs(`cat <<A\nEOF\n${body}\nA`), `cat <<A\n${stub(n + 4)}\nA`)
  // A here-string, a short body and an unterminated one are left alone.
  for (const c of [`cat <<< "${body}"`, `cat <<EOF\nhi\nEOF`, `cat <<EOF\n${body}`]) assert.equal(stubHeredocs(c), c)
  assert.equal(isStubbed(stubHeredocs(`cat <<EOF\n${body}\nEOF`)), true)
  assert.equal(isStubbed(`echo '${stub(5)}'`), false)
  assert.equal(stubHeredocs(stubHeredocs(`cat <<EOF\n${body}\nEOF`)), stubHeredocs(`cat <<EOF\n${body}\nEOF`))
})

test('a Bash call has its here-documents stubbed', () => {
  const heredoc = `cat > b <<EOF\n${long}\nEOF`
  const m = [...turn(1, 'Bash', { command: heredoc }), ...turn(2, 'Bash', { command: 'ls' })]
  const s = apply(m, stubAll, { requests: 1, turns: 0 })
  assert.deepEqual(counts(s), { 'tool:stub': 1 })
  assert.equal((s.msgs[1].content as any[])[1].input.command, `cat > b <<EOF\n${stub(5000)}\nEOF`)
})

test('tools and reasoning have their own rules', () => {
  const s = apply(msgs, stubAll, { requests: 1, turns: 0 })
  assert.deepEqual(counts(s), { 'tool:stub': 1 })
  assert.equal((s.msgs[1].content as any[])[0].type, 'thinking')
})

test('applying is idempotent', () => {
  const once = apply(msgs, stubAll, { requests: 5, turns: 2 })
  const twice = apply(once.msgs, stubAll, { requests: 5, turns: 2 })
  assert.deepEqual(twice.msgs, once.msgs)
  assert.equal(twice.treated.size, 0)
})

test('cold always advances; warm only when savings outweigh the rewrite', () => {
  const keep = apply(msgs, stubAll, { requests: 0, turns: 0 }).msgs
  const adv = apply(msgs, stubAll, { requests: 5, turns: 2 }).msgs
  assert.equal(gate(keep, adv, []).advanced, true)
  assert.equal(gate(keep, adv, keep).advanced, true) // the results are most of the history
  // Saving a few characters at the start of a long history does not pay.
  const big: ApiMsg[] = [{ role: 'user', content: 'pp' }, { role: 'user', content: long.repeat(40) }]
  const tiny: ApiMsg[] = [{ role: 'user', content: 'p' }, big[1]]
  assert.equal(gate(big, tiny, big).advanced, false)
  assert.equal(gate(big, tiny, []).advanced, true)
  assert.equal(gate(msgs, msgs, []).advanced, false)
})

test('a request with no breakpoints in its messages never advances', () => {
  const unmarked = (ms: readonly ApiMsg[]): ApiMsg[] => JSON.parse(JSON.stringify(ms, (k, v) => (k === 'cache_control' ? undefined : v)))
  const keep = unmarked(apply(msgs, stubAll, { requests: 0, turns: 0 }).msgs)
  const adv = unmarked(apply(msgs, stubAll, { requests: 5, turns: 2 }).msgs)
  assert.equal(decide(keep, adv, new Set(), 's', modelOf('claude-haiku-5-5')).advanced, false)
})

test('a thinking block is sized by the tokens it bills, not its signature', () => {
  const sig = 's'.repeat(2000)
  const block = { type: 'thinking', thinking: '', signature: sig }
  const think = (sg: string): ApiMsg => ({ role: 'assistant', content: [{ ...block, signature: sg }, { type: 'text', text: 'a' }] })
  const tail: ApiMsg[] = [{ role: 'user', content: 'x'.repeat(3000) }]
  const keep = [{ role: 'user', content: 'p' } as ApiMsg, think(sig), ...tail]
  const drop = [keep[0], { role: 'assistant', content: [{ type: 'text', text: 'a' }] } as ApiMsg, ...tail]
  // Unknown, it is put at 0.13 tokens a signature character: 2000 chars of
  // signature size as 667 of text.
  assert.equal(sizeOf(block, new Map()), 667 - 2000 + JSON.stringify(block).length)
  // A block that billed little is not worth the rewrite; one that billed much is.
  assert.equal(gate(keep, drop, keep, 'claude-haiku-5-5', new Map([[hash(sig), 50]])).advanced, false)
  assert.equal(gate(keep, drop, keep, 'claude-haiku-5-5', new Map([[hash(sig), 3000]])).advanced, true)
})

test('a model with cheaper reads makes a rewrite cost more of them', () => {
  // Saving S of a rewrite R ≈ 3S: M R - (M + 1) S is about 37 S at M = 19, within K S
  // = 40 S, and about 77 S at M = 39, beyond it.
  const head: ApiMsg[] = [{ role: 'user', content: 'p' }]
  const keep = [...head, { role: 'user', content: 'x'.repeat(1000) } as ApiMsg, { role: 'user', content: 'y'.repeat(2000) } as ApiMsg]
  const drop = [...head, { role: 'user', content: '' } as ApiMsg, keep[2]]
  assert.equal(writeCost(modelOf('claude-haiku-5-5')), 19)
  assert.equal(writeCost(modelOf('claude-opus-5-5')), 39)
  // A 5-minute write is 1.25x input.
  assert.ok(Math.abs(writeCost({ ...modelOf('claude-haiku-5-5'), ttl: 300 }) - 11.5) < 1e-9)
  // As is one capped below 5 minutes by --cache-ttl-seconds (server.ts, prepare).
  assert.ok(Math.abs(writeCost({ ...modelOf('claude-haiku-5-5'), ttl: 120 }) - 11.5) < 1e-9)
  assert.ok(Math.abs(writeCost(modelOf('gpt-6-luna'), true) - 11.5) < 1e-9)
  // Sol reads at 0.05x input, not luna's 0.1x, so a write costs twice the reads.
  assert.ok(Math.abs(writeCost(modelOf('gpt-6.1-sol'), true) - 24) < 1e-9)
  // Sonnet 5 reads at 0.1x, so a 5-minute write costs 11.5 reads and an hour's 19.
  assert.ok(Math.abs(writeCost({ ...modelOf('claude-sonnet-5'), ttl: 300 }) - 11.5) < 1e-9)
  assert.ok(Math.abs(writeCost(modelOf('claude-sonnet-5')) - 19) < 1e-9)
  assert.equal(gate(keep, drop, keep).advanced, true)
  assert.equal(gate(keep, drop, keep, 'claude-opus-5-5').advanced, false)
})

test('advancing reads only through an entry the cache holds', () => {
  // A long head, a 1000-character change, then a 2000-character tail. With an
  // entry at every block, advancing rewrites 3000 characters to save 1000; with
  // one only where the last request ended, it rewrites the head as well.
  const head: ApiMsg[] = [{ role: 'user', content: 'h'.repeat(20000) }, { role: 'user', content: 'p' }]
  const keep = [...head, { role: 'user', content: 'x'.repeat(1000) } as ApiMsg, { role: 'user', content: 'y'.repeat(2000) } as ApiMsg]
  const drop = [...head, { role: 'user', content: '' } as ApiMsg, keep[3]]
  const atHead = gate(keep, drop, keep)
  assert.equal(atHead.advanced, true)
  assert.equal(atHead.rewriteChars, positionsOf(tailed(keep), 's', new Map()).slice(2).reduce((n, p) => n + p.size, 0))
  const live = new Set(positionsOf(tailed(keep), 's', new Map()).filter((p) => p.breakpoint).map((p) => p.prefix))
  const atEnd = decide(tailed(keep), tailed(drop), live, 's', modelOf('claude-haiku-5-5'))
  assert.equal(atEnd.cold, false)
  assert.equal(atEnd.advanced, false)
  assert.ok(atEnd.rewriteChars > 23000)
})

test('a breakpoint where the messages stop matching them settled lets a move read through it', () => {
  // As above, but the requests before the move carried a breakpoint on the last
  // block before the change, so the move reads the head and rewrites the rest.
  const head: ApiMsg[] = [{ role: 'user', content: 'h'.repeat(20000) }, { role: 'user', content: 'p' }]
  const keep = [...head, { role: 'user', content: 'x'.repeat(1000) } as ApiMsg, { role: 'user', content: 'y'.repeat(2000) } as ApiMsg]
  const drop = [...head, { role: 'user', content: '' } as ApiMsg, keep[3]]
  const end = settledEnd(keep, drop, 's', new Map())
  const [a, b] = [anchored(tailed(keep), end, 's', new Map()), anchored(tailed(drop), end, 's', new Map())]
  assert.deepEqual(blocks(a[1])[0].cache_control, { type: 'ephemeral', ttl: '1h' })
  assert.deepEqual(blocks(b[1])[0].cache_control, { type: 'ephemeral', ttl: '1h' })
  const live = new Set(positionsOf(a, 's', new Map()).filter((p) => p.breakpoint).map((p) => p.prefix))
  const d = decide(a, b, live, 's', modelOf('claude-haiku-5-5'))
  assert.equal(d.advanced, true)
  assert.ok(d.rewriteChars < 4000)
})

test('the settled breakpoint skips thinking and leaves the message ones in place', () => {
  const end = settledEnd(msgs, apply(msgs, stubAll, { requests: Infinity, turns: Infinity }).msgs, 's', new Map())
  // Turn 1's first response is where trimming starts: its thinking and call
  // change, so the breakpoint goes on the prompt before them.
  const a = anchored(tailed(msgs), end, 's', new Map())
  assert.ok(blocks(a[0])[1].cache_control)
  assert.equal(a.flatMap(blocks).filter((b) => b.cache_control).length, 5)
  // Nothing settled differs: the last block already has a breakpoint, so none is added.
  assert.equal(anchored(tailed(msgs), settledEnd(msgs, msgs, 's', new Map()), 's', new Map()).flatMap(blocks).filter((b) => b.cache_control).length, 4)
})

test('the system prompt gives up its first breakpoint, and only when it has two', () => {
  const c = { type: 'ephemeral', ttl: '1h' }
  const system = [{ type: 'text', text: 'billing' }, { type: 'text', text: 'identity', cache_control: c }, { type: 'text', text: 'prompt', cache_control: c }]
  assert.deepEqual(freedSystem(system), [system[0], { type: 'text', text: 'identity' }, system[2]])
  assert.equal(freedSystem([system[0], system[2]]), undefined)
  assert.equal(freedSystem('a string'), undefined)
})

test('an entry more than 20 blocks before every breakpoint is not read', () => {
  const msgs = Array.from({ length: 20 + 3 }, (_, i): ApiMsg => ({ role: 'user', content: `m${i}` }))
  const first = msgs.slice(0, 2)
  assert.equal(decide(tailed(msgs), tailed(msgs.slice(1)), new Set(positionsOf(first, 's', new Map()).map((p) => p.prefix)), 's', modelOf('claude-haiku-5-5')).cold, true)
  const near = msgs.slice(0, 3)
  assert.equal(decide(tailed(msgs), tailed(msgs.slice(1)), new Set(positionsOf(near, 's', new Map()).map((p) => p.prefix)), 's', modelOf('claude-haiku-5-5')).cold, false)
})

test('a run of tool calls or results is one lookback position', () => {
  const calls: ApiMsg = { role: 'assistant', content: Array.from({ length: 20 + 5 }, (_, i) => ({ type: 'tool_use', id: `t${i}`, name: 'Read', input: {} })) }
  const results: ApiMsg = { role: 'user', content: Array.from({ length: 20 + 5 }, (_, i) => ({ type: 'tool_result', tool_use_id: `t${i}`, content: 'x' })) }
  const pos = positionsOf(tailed([{ role: 'user', content: 'go' }, calls, results]), 's', new Map())
  assert.equal(readThrough(pos, new Set([pos[0].prefix]), 20), 0)
})

test('a 5-minute entry is read only on the last breakpoint, else the entry before it', () => {
  const msgs: ApiMsg[] = ['p1', 'q', 'p2'].map((t) => ({ role: 'user', content: [{ type: 'text', text: t }] }))
  const at = (marks: number[]) => positionsOf(msgs.map((m, i) => (marks.includes(i) ? { ...m, content: [{ ...blocks(m)[0], cache_control: { type: 'ephemeral', ttl: '1h' } }] } : m)), 's', new Map())
  const [p1, q] = at([]).map((p) => p.prefix)
  const short = new Set([q])
  const live = new Set([p1, q])
  // Past it (H), or on it with one past it (N): the 1-hour entry before it.
  assert.equal(readThrough(at([2]), live, 20, short), 0)
  assert.equal(readThrough(at([0, 1, 2]), live, 20, short), 0)
  // On it, the last: read (A1); with no 1-hour entry before it, past it: none (A).
  assert.equal(readThrough(at([1]), live, 20, short), 1)
  assert.equal(readThrough(at([2]), new Set([q]), 20, short), -1)
  // No short entries: as before.
  assert.equal(readThrough(at([2]), live, 20), 1)
})

test('a block is the same size with a breakpoint as without, as its prefix is the same', () => {
  const b = { type: 'text', text: 'look around' }
  assert.equal(sizeOf({ ...b, cache_control: { type: 'ephemeral' } }, new Map()), sizeOf(b, new Map()))
})

test('with automatic caching, a request reads back only 20 user runs from its end', () => {
  const turn = (i: number): ApiMsg[] => [
    { role: 'user', content: [{ type: 'text', text: `q${i}` }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: long }] },
    { role: 'assistant', content: [{ type: 'text', text: `a${i}` }] },
  ]
  const before = Array.from({ length: 30 }, (_, i) => turn(i)).flat()
  // What prepare records: each request's end, a request ending at each user message.
  const live = new Set(before.flatMap((m, k) => (m.role === 'user' ? [positionsOf(before.slice(0, k + 1), 's', new Map(), true).at(-1)!.prefix] : [])))
  const stubbedAt = (j: number) => before.map((m, k) => (k === j ? { ...m, content: [{ type: 'tool_result', tool_use_id: `t${(j - 2) / 4}`, content: stub(5000) }] } : m))
  const grown = [...before, { role: 'user', content: [{ type: 'text', text: 'next' }] } as ApiMsg]
  const pos = (msgs: ApiMsg[]) => positionsOf(msgs, 's', new Map(), true)
  // Growing reads up to the end of the last request, its tool result: the answer after it was never sent.
  assert.equal(readThrough(pos(grown), live, 20), pos(before).length - 2)
  // A change within reach reads up to the user run before it; one further back, nothing.
  assert.equal(readThrough(pos(stubbedAt(110)), live, 20), 108)
  assert.equal(readThrough(pos(stubbedAt(2)), live, 20), -1)
})

// Turns of a prompt, a call, its result and an answer, for explicit breakpoints.
const bpTurn = (i: number): ApiMsg[] => [
  { role: 'user', content: [{ type: 'text', text: `q${i}` }] },
  { role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'read', input: {} }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: long }] },
  { role: 'assistant', content: [{ type: 'text', text: `a${i}` }] },
]
const markable = RESPONSES.markable!

test('with automatic caching, an explicit breakpoint reads the entry at its end however far back, and only that one', () => {
  const before = Array.from({ length: 30 }, (_, i) => bpTurn(i)).flat()
  const pos = (msgs: ApiMsg[]) => positionsOf(msgs, 's', new Map(), true)
  const live = new Set(pos(before).filter((p) => !p.joined || p.breakpoint).map((p) => p.prefix))
  // Turn 1's result stubbed, past the lookback from the end.
  const stubbed = before.map((m, k) => (k === 6 ? { ...m, content: [{ type: 'tool_result', tool_use_id: 't1', content: stub(5000) }] } : m))
  assert.equal(readThrough(pos(stubbed), live, 20), -1)
  // Anchored on turn 1's prompt, the last live block before the change that Responses can mark, it reads through there.
  const end = liveEnd(stubbed, live, 's', new Map(), markable)
  const marked = anchored(stubbed, end, 's', new Map(), true)
  assert.deepEqual(blocks(marked[4])[0].cache_control, { type: 'ephemeral' })
  assert.equal(readThrough(pos(marked), live, 20), 4)
  // It looks nowhere else: with no entry at its end, it finds none, though one is a block before.
  assert.equal(readThrough(pos(marked), new Set([pos(before)[3].prefix]), 20), -1)
  // It makes no entry where the request reads through it; the request's end it does.
  const pm = pos(marked)
  assert.deepEqual(entriesOf(pm, 4), [pm[4].prefix, pm.at(-1)!.prefix])
  // The cost model sees the same: the move reads through the anchor, and
  // rewrites only what follows it, where without one it rewrote all.
  const sol = modelOf('gpt-6.1-sol')
  const without = decide(before, stubbed, live, 's', sol, new Map(), true)
  const withAnchor = decide(anchored(before, end, 's', new Map(), true), marked, live, 's', sol, new Map(), true)
  const through = pos(before).slice(0, 5).reduce((n, p) => n + p.size, 0)
  assert.equal(withAnchor.rewriteChars, without.rewriteChars - through)
})

test('with automatic caching, the anchor goes at the last live entry before the trim, not where the messages settle', () => {
  const before = Array.from({ length: 30 }, (_, i) => bpTurn(i)).flat()
  const pos = (msgs: ApiMsg[]) => positionsOf(msgs, 's', new Map(), true)
  const live = new Set(pos(before).filter((p) => !p.joined || p.breakpoint).map((p) => p.prefix))
  const stubbedAt = (...js: number[]) => before.map((m, k) => (js.includes(k) ? { ...m, content: [{ type: 'tool_result', tool_use_id: `t${(k - 2) / 4}`, content: stub(5000) }] } : m))
  // This trim stubs turn 15's result, past the lookback from the end.
  const trim = stubbedAt(62)
  assert.equal(readThrough(pos(trim), live, 20), -1)
  // On the first prompt it reads only that; on turn 0's call, nothing, though only joined blocks are between.
  assert.equal(readThrough(pos(anchored(trim, pos(before)[0].prefix, 's', new Map(), true)), live, 20), 0)
  assert.equal(readThrough(pos(anchored(trim, pos(before)[1].prefix, 's', new Map(), true)), live, 20), -1)
  // At the last live entry it can mark, turn 15's prompt, it reads all before the change.
  const at = anchored(trim, liveEnd(trim, live, 's', new Map(), markable), 's', new Map(), true)
  assert.equal(readThrough(pos(at), live, 20), 60)
  // An entry that has expired isn't one: it goes back to the one before.
  const fewer = new Set([...live].filter((h) => h !== pos(before)[60].prefix))
  assert.equal(liveEnd(trim, fewer, 's', new Map(), markable), pos(before)[58].prefix)
  assert.equal(liveEnd(trim, new Set(), 's', new Map(), markable), undefined)
})

test('with automatic caching, the anchor goes on the last live block before the change that the protocol can mark', () => {
  const msgs: ApiMsg[] = [
    { role: 'user', content: [{ type: 'text', text: 'go' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'tool_use', id: 't0', name: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't0', content: long }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'sig2' }, { type: 'text', text: 'done' }] },
  ]
  const p = positionsOf(msgs, 's', new Map())
  const live = new Set(p.map((q) => q.prefix))
  // The first answer's reasoning dropped: an answer's blocks can't be marked, so it goes on the prompt before.
  const dropped = msgs.map((m, k) => (k === 1 ? { ...m, content: blocks(m).slice(1) } : m))
  const end = liveEnd(dropped, live, 's', new Map(), markable)
  assert.equal(end, p[0].prefix)
  // The second answer's: on the tool's result before it.
  const dropped2 = msgs.map((m, k) => (k === 3 ? { ...m, content: blocks(m).slice(1) } : m))
  assert.equal(liveEnd(dropped2, live, 's', new Map(), markable), p[3].prefix)
  // A block anchored is a copy, which names the block it was made from.
  const a = anchored(msgs, end, 's', new Map(), true)
  assert.equal(unmarked.get(blocks(a[0])[0]), blocks(msgs[0])[0])
  assert.equal(a[2], msgs[2])
  // Without explicit, messages with no breakpoint get none.
  assert.deepEqual(anchored(msgs, end, 's', new Map()), msgs)
})

test('with automatic caching, no breakpoint goes on an output with no text, where the request before ended', () => {
  // The last request ended on a command that printed nothing; the one before it, on a result.
  const msgs: ApiMsg[] = [
    ...bpTurn(0).slice(0, 3),
    { role: 'assistant', content: [{ type: 'tool_use', id: 'e', name: 'exec', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'e', content: '' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'f', name: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'f', content: long }] },
  ]
  const p = positionsOf(msgs, 's', new Map())
  const live = new Set(p.slice(0, 5).map((q) => q.prefix))
  // The live anchor goes back to the result before it, and so does a settled boundary there.
  assert.equal(liveEnd(msgs, live, 's', new Map(), markable), p[2].prefix)
  const final = msgs.map((m, k) => (k === 6 ? { ...m, content: [{ type: 'tool_result', tool_use_id: 'f', content: stub(5000) }] } : m))
  assert.equal(settledEnd(msgs, final, 's', new Map(), markable), p[2].prefix)
})

test('with automatic caching, a trim writes an entry at its settled boundary, which the next trim reads however far back', () => {
  // 30 turns and the next one's prompt, call and result.
  const whole = [...Array.from({ length: 30 }, (_, i) => bpTurn(i)).flat(), ...bpTurn(30).slice(0, 3)]
  const pos = (msgs: readonly ApiMsg[]) => positionsOf(msgs, 's', new Map(), 'items')
  // The first `n` turns' results stubbed; all of them, the messages settled.
  const stubbedTo = (n: number, msgs = whole) => msgs.map((m, k) => (k % 4 === 2 && k < 4 * n ? { ...m, content: [{ type: 'tool_result', tool_use_id: `t${(k - 2) / 4}`, content: stub(5000) }] } : m))
  const final = stubbedTo(31)
  const marked = (msgs: ApiMsg[], live: ReadonlySet<string>) => anchored(anchored(msgs, liveEnd(msgs, live, 's', new Map(), markable), 's', new Map(), true), settledEnd(msgs, final, 's', new Map(), markable), 's', new Map(), true)
  const marks = (msgs: ApiMsg[]) => msgs.flatMap((m, k) => (blocks(m).some((b) => b.cache_control) ? [k] : []))
  // The entries before any trim: one where each request ended, the last at turn 29's result.
  const untrimmed = whole.slice(0, 120)
  const live = new Set(untrimmed.flatMap((m, k) => (m.role === 'user' ? [pos(untrimmed.slice(0, k + 1)).at(-1)!.prefix] : [])))
  // The first trim, on turn 30's prompt, stubs turns 0 to 9. Its boundary is
  // turn 10's prompt: the call after it is the last block before turn 10's
  // result, which a later trim stubs, but Responses can't mark an answer's block.
  const first = stubbedTo(10, whole.slice(0, 121))
  assert.equal(settledEnd(first, final, 's', new Map()), pos(first)[41].prefix)
  assert.equal(settledEnd(first, final, 's', new Map(), markable), pos(first)[40].prefix)
  // Sent marked there and on its last live entry, the first prompt, it reads
  // that prompt and writes entries at the boundary and at its end.
  const sent = marked(first, live)
  assert.deepEqual(marks(sent), [0, 40])
  const p1 = pos(sent)
  assert.equal(readThrough(p1, live, 20), 0)
  assert.deepEqual(entriesOf(p1, 0), [p1[0].prefix, p1[40].prefix, p1[120].prefix])
  const after = new Set([...live, ...entriesOf(p1, 0)])
  // The request after it has the same boundary, which it reads through:
  // marked there and at the trim's end, it writes only its own end.
  const grown = stubbedTo(10)
  const between = marked(grown, after)
  assert.deepEqual(marks(between), [40, 120])
  const pb = pos(between)
  assert.equal(readThrough(pb, after, 20), 120)
  assert.deepEqual(entriesOf(pb, 120), [pb[120].prefix, pb[122].prefix])
  // The next trim stubs turns 10 to 19: its last live entry is the first
  // trim's boundary, 82 blocks from its end, and its own boundary turn 20's prompt.
  const later = new Set([...after, pb[122].prefix])
  const second = marked(stubbedTo(20), later)
  assert.deepEqual(marks(second), [40, 80])
  const p2 = pos(second)
  assert.equal(readThrough(p2, later, 20), 40)
  assert.deepEqual(entriesOf(p2, 40), [p2[40].prefix, p2[80].prefix, p2[122].prefix])
  // Had the first trim gone without its boundary's mark, no entry would be
  // there, as no request ended there: the second reads only the first prompt.
  const without = new Set([...later].filter((e) => e !== p1[40].prefix))
  assert.equal(readThrough(pos(marked(stubbedTo(20), without)), without, 20), 0)
  // The cost model sees it: the second trim rewrites only what follows the boundary.
  const sol = modelOf('gpt-6.1-sol')
  const rewrites = (live: ReadonlySet<string>) => decide(marked(grown, live), marked(stubbedTo(20), live), live, 's', sol, new Map(), true).rewriteChars
  assert.equal(rewrites(without) - rewrites(later), p2.slice(1, 41).reduce((n, p) => n + p.size, 0))
})

test("with automatic caching, a trim writes an entry where the turn's next trim starts, which that trim reads past its settled boundary", () => {
  // One turn of 12 requests, each a call with reasoning before it. A call is
  // stubbed 2 requests on; the reasoning goes when the turn is over.
  const step = (i: number): ApiMsg[] => [
    { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: `sig${i}` }, { type: 'tool_use', id: `t${i}`, name: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: `${i} ${long}` }] },
  ]
  const whole: ApiMsg[] = [{ role: 'user', content: [{ type: 'text', text: 'go' }] }, ...Array.from({ length: 12 }, (_, i) => step(i)).flat()]
  const p: PartRules = { ...allCalls([{ action: 'stub', eligible_after: '2 requests' }]), reasoning: [{ action: 'drop', eligible_after: '0 turns' }] }
  const pos = (msgs: readonly ApiMsg[]) => positionsOf(msgs, 's', new Map(), 'items')
  const none = new Map<string, number>()
  // The first `n` requests' messages, trimmed as of the first `to` of them.
  const trimmed = (n: number, to = n) => apply(whole.slice(0, 1 + 2 * n), p, clockOf(whole.slice(0, 1 + 2 * to))).msgs
  const ends = (msgs: ApiMsg[], n: number) => {
    const raw = whole.slice(0, 1 + 2 * n)
    return [settledEnd(msgs, fullyTrimmed(raw, p).msgs, 's', none, markable), settledEnd(msgs, trimmedInTurn(raw, p, 0).msgs, 's', none, markable, true)]
  }
  const marked = (msgs: ApiMsg[], n: number, live: ReadonlySet<string>, inTurn = true) =>
    [liveEnd(msgs, live, 's', none, markable), ...ends(msgs, n).slice(0, inTurn ? 2 : 1)].reduce((x, e) => anchored(x, e, 's', none, true), msgs)
  const marks = (msgs: ApiMsg[]) => msgs.flatMap((m, k) => (blocks(m).some((b) => b.cache_control) ? [k] : []))
  // The entries before any trim: one where each of the first 7 requests ended.
  const live = new Set(Array.from({ length: 7 }, (_, n) => pos(whole.slice(0, 1 + 2 * n)).at(-1)!.prefix))
  // The first trim, on the 7th request's result, stubs calls 0 to 3. Settled,
  // the reasoning before call 0 is gone, so that boundary is the prompt; with
  // the turn still on, the next change is call 4's result, and the last block
  // before it Responses can mark is call 3's result, stubbed.
  const first = trimmed(7)
  const [settled, inTurn] = ends(first, 7)
  assert.equal(settled, pos(first)[0].prefix)
  assert.equal(inTurn, pos(first)[12].prefix)
  const sent = marked(first, 7, live)
  assert.deepEqual(marks(sent), [0, 8])
  const p1 = pos(sent)
  assert.equal(readThrough(p1, live, 20), 0)
  assert.deepEqual(entriesOf(p1, 0), [p1[0].prefix, p1[12].prefix, p1[21].prefix])
  // The requests after it, untrimmed further, read through both and write their ends.
  let after = new Set([...live, ...entriesOf(p1, 0)])
  for (const n of [8, 9]) {
    const pb = pos(marked(trimmed(n, 7), n, after))
    assert.equal(readThrough(pb, after, 20), pb.length - 4)
    after = new Set([...after, ...entriesOf(pb, pb.length - 4)])
  }
  // The second trim, on the 10th, stubs calls 4 to 6, from call 4's result on:
  // marked at the prompt, its settled boundary still, at call 3's result,
  // its last live entry, and at call 6's, where the next trim starts, it
  // reads through call 3's; without that entry, only the prompt.
  const second = marked(trimmed(10), 10, after)
  assert.deepEqual(marks(second), [0, 8, 14])
  assert.equal(readThrough(pos(second), after, 20), 12)
  const without = new Set([...after].filter((e) => e !== p1[12].prefix))
  assert.equal(readThrough(pos(marked(trimmed(10), 10, without)), without, 20), 0)
  // The cost model sees it: the trim rewrites only what follows that entry.
  const sol = modelOf('gpt-6.1-sol')
  const rewrites = (live: ReadonlySet<string>, inTurn: boolean) => decide(marked(trimmed(10, 7), 10, live, inTurn), marked(trimmed(10), 10, live, inTurn), live, 's', sol, none, true).rewriteChars
  assert.equal(rewrites(without, false) - rewrites(after, true), pos(second).slice(1, 13).reduce((n, q) => n + q.size, 0))
  // Messages with nothing more due in the turn have no such boundary; their settled one is their end.
  const done = trimmedInTurn(whole, p, 0).msgs
  assert.equal(settledEnd(done, done, 's', none, markable, true), undefined)
  assert.equal(settledEnd(done, done, 's', none, markable), pos(done).at(-1)!.prefix)
})

test('the system prompt is marked on its last block with text', () => {
  const system = [{ type: 'text', text: 'You are Codex.' }, { type: 'text', text: '<environment_context>' }, { type: 'text', text: ' \n' }]
  assert.deepEqual(markedSystem(system), [system[0], { ...system[1], cache_control: { type: 'ephemeral' } }, system[2]])
  // The entries' names don't change with it.
  assert.equal(seedOf('m', [], markedSystem(system), false), seedOf('m', [], system, false))
  // One with no text, or not in blocks, is left as it is.
  assert.deepEqual(markedSystem([system[2]]), [system[2]])
  assert.equal(markedSystem('You are Codex.'), 'You are Codex.')
  assert.equal(markedSystem(undefined), undefined)
})

test('with automatic caching counted in items, a request reads back only that many blocks', () => {
  const turn = (i: number): ApiMsg[] => [
    { role: 'user', content: [{ type: 'text', text: `q${i}` }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: long }] },
    { role: 'assistant', content: [{ type: 'text', text: `a${i}` }] },
  ]
  const before = Array.from({ length: 30 }, (_, i) => turn(i)).flat()
  const live = new Set(before.flatMap((m, k) => (m.role === 'user' ? [positionsOf(before.slice(0, k + 1), 's', new Map(), 'items').at(-1)!.prefix] : [])))
  const stubbedAt = (j: number) => before.map((m, k) => (k === j ? { ...m, content: [{ type: 'tool_result', tool_use_id: `t${(j - 2) / 4}`, content: stub(5000) }] } : m))
  // A change 31 blocks from the end: past 20 items, though only 16 user runs.
  assert.equal(readThrough(positionsOf(stubbedAt(90), 's', new Map(), 'items'), live, 20), -1)
  assert.equal(readThrough(positionsOf(stubbedAt(90), 's', new Map(), true), live, 20), 88)
  assert.equal(readThrough(positionsOf(stubbedAt(110), 's', new Map(), 'items'), live, 20), 108)
  // Sol's lookback counts items with automatic caching; a model without lookbackCounts, runs.
  assert.equal(counting(modelOf('gpt-6.1-sol'), true), 'items')
  assert.equal(counting(modelOf('gpt-6.1-sol'), false), false)
  assert.equal(counting(modelOf('claude-haiku-5-5'), true), true)
})

test('with automatic caching, the one entry a request leaves is at its end', () => {
  // Codex sends a prompt with the instructions beside it, two user messages in one request.
  const sent: ApiMsg[] = [
    { role: 'user', content: [{ type: 'text', text: 'instructions' }] },
    { role: 'user', content: [{ type: 'text', text: 'go' }] },
  ]
  for (const counts of [true, 'items'] as const) {
    const pos = positionsOf(sent, 's', new Map(), counts)
    // With no entry read, the request leaves one, at its end.
    const live = new Set(entriesOf(pos, readThrough(pos, new Set(), 78)))
    assert.deepEqual([...live], [pos[1].prefix])
    // So a later request that keeps only the first message reads nothing: no request ended there.
    assert.equal(readThrough(positionsOf([sent[0], { role: 'user', content: [{ type: 'text', text: 'other' }] }], 's', new Map(), counts), live, 78), -1)
    // One that reads an earlier request's end refreshes it too.
    const grown = positionsOf([...sent, { role: 'user', content: [{ type: 'text', text: 'more' }] }], 's', new Map(), counts)
    assert.deepEqual(entriesOf(grown, readThrough(grown, live, 78)), [pos[1].prefix, grown[2].prefix])
  }
})

test("a request's breakpoints give its entries' lifetime", () => {
  const hour = { type: 'ephemeral', ttl: '1h' }
  const five = { type: 'ephemeral' }
  const body = (system: object, last: object) => ({ system: [{ type: 'text', text: 's', cache_control: system }], messages: [{ role: 'user', content: [{ type: 'text', text: 'u', cache_control: last }] }] })
  assert.equal(markedTtl(body(hour, hour)), 3600)
  // Bedrock clients often leave the TTL out: the API's 5 minutes.
  assert.equal(markedTtl(body(five, five)), 300)
  assert.equal(markedTtl(body(hour, five)), 300)
  assert.equal(markedTtl({ messages: [{ role: 'user', content: 'u' }] }), undefined)
})

test("setting a policy file's skill list changes only that value's text", () => {
  const rules = [{ name: 'init', action: 'stub' as const, text: 'Set "up" memory]', replaces: 'ab' }, { name: 'x-*', action: 'drop' as const }]
  const head = '{\n  // not JSON, but kept as written\n  "conversation_shaver_rules":   { "tool": [ { "on": "step", "wait": 4, "action": "drop" } ] },\n  "note": "skill_shaver_rules: [ }",\n  "nested": { "skill_shaver_rules": [1] },\n  "skill_shaver_rules": '
  const tail = ',\n  "tool_shaver_rules": {}\n}\n'
  const text = head + '[\n    { "name": "old", "action": "keep" }\n  ]' + tail
  const out = withList(text, 'skill_shaver_rules', rules)
  assert.ok(out.startsWith(head) && out.endsWith(tail))
  assert.deepEqual(JSON.parse(out.slice(head.length, out.length - tail.length)), rules)
  for (const file of ['{\n  "conversation_shaver_rules": {}\n}\n', '{}\n']) {
    const added = JSON.parse(withList(file, 'skill_shaver_rules', rules))
    assert.deepEqual(added, { ...JSON.parse(file), skill_shaver_rules: rules })
  }
})

test("a policy file's tool rules are set in place, by harness", () => {
  const rules = { claude: [{ name: 'Bash', action: 'keep' }, { name: '*', action: 'defer' }], codex: [] }
  const file = '{\n  "conversation_shaver_rules": {},\n  "tool_shaver_rules": { "claude": [] },\n  "skill_shaver_rules": []\n}\n'
  const out = withList(file, 'tool_shaver_rules', rules)
  assert.deepEqual(Object.entries(JSON.parse(out)), [['conversation_shaver_rules', {}], ['tool_shaver_rules', rules], ['skill_shaver_rules', []]])
})

test("a request's cache entries are named by the base the API caches", () => {
  const header = (v: string) => ({ type: 'text', text: `x-anthropic-billing-header: cc_version=${v}; cc_entrypoint=cli;` })
  const system = [header('2.1.329'), { type: 'text', text: 'You are Claude Code.' }]
  const tools = [{ name: 'Bash', input_schema: {} }, { name: 'Monitor', input_schema: {}, defer_loading: true }]
  const seed = seedOf('m', tools, system, true)
  // Neither a deferred tool nor the billing header is in the cached prefix.
  assert.equal(seedOf('m', [tools[0]], system, true), seed)
  assert.equal(seedOf('m', tools, [header('2.1.330'), system[1]], true), seed)
  // A loaded tool and the rest of the system prompt are.
  assert.notEqual(seedOf('m', [...tools, { name: 'Read', input_schema: {} }], system, true), seed)
  assert.notEqual(seedOf('m', tools, [system[0], { type: 'text', text: 'You are Codex.' }], true), seed)
  // Automatic caching names them by the whole base, as everything was before.
  assert.equal(seedOf('m', tools, system, false), wholeSeedOf('m', tools, system))
  assert.notEqual(seedOf('m', [tools[0]], system, false), seedOf('m', tools, system, false))
})

test('a trim drops the latest notes newer ones replace, once the request replacing them is done', () => {
  const counter = (n: number) => `<total_tokens>${1000 - n} tokens left</total_tokens>`
  const ending = (t: ApiMsg[], n: number) => [...t.slice(0, -1), { role: 'system', content: counter(n) } as ApiMsg]
  const [a, b, c, d] = [1, 2, 3, 4].map((n) => ending(turn(n, 'Bash', { command: 'ls' }), n))
  // Beside turn 2's tool result, a block holding a nudge and a counter; after
  // turn 2, a user message holding only a counter.
  const result = b[2] as { role: 'user'; content: Array<Record<string, unknown>> }
  b[2] = { ...result, content: [...result.content, { type: 'text', text: `<system-reminder>\nThe user hasn't heard from you in a while.\n\n${counter(20)}\n</system-reminder>` }] } as ApiMsg
  const alone: ApiMsg = { role: 'user', content: [{ type: 'text', text: `<system-reminder>\n${counter(25)}\n</system-reminder>` }] }
  const convo = [...a, ...b, alone, ...c, ...d]
  const left = (out: readonly ApiMsg[]) => out.flatMap(blocks).map((x) => String(x.text ?? '')).join('\n').match(/<total_tokens>\d+/g)?.length ?? 0
  const now = apply(convo, {}, clockOf(convo)).msgs
  assert.equal(left(convo), 6)
  // The two newest counters stay: the request replacing turn 3's isn't done.
  // Older system ones go; the one alone in a user message, which dropping
  // would leave empty, leaves a stub in its place.
  assert.equal(left(now), 2)
  assert.equal(now.length, convo.length - 2)
  assert.ok(now.some((m) => m.role === 'user' && blocks(m).length === 1 && STUB.test(String(blocks(m)[0].text))))
  assert.equal(now.flatMap(blocks).find((x) => String(x.text).includes("hasn't heard"))?.text, "<system-reminder>\nThe user hasn't heard from you in a while.\n</system-reminder>")
  assert.deepEqual(apply(convo, {}, { requests: 0, turns: 0 }).msgs, convo)
  // Only ever more go as the clock moves.
  const counts = Array.from({ length: clockOf(convo).requests + 1 }, (_, r) => left(apply(convo, {}, { requests: r, turns: clockOf(convo).turns }).msgs))
  assert.deepEqual([...counts].sort((x, y) => y - x), counts)
  assert.ok(counts[0] === 6 && counts.at(-1) === 2)
})

test('a trim drops file notes by file_read_calls\' rules and task output by shell_calls\'', () => {
  const changed = '<system-reminder>\nNote: /a.ts changed on disk since you last read it.\n</system-reminder>'
  const done = '<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\nA background task finished.\n</system-reminder>'
  const [a, b, c] = [turn(1, 'Bash', { command: 'ls' }), turn(2, 'Bash', { command: 'ls' }), turn(3, 'Bash', { command: 'ls' })]
  const result = a[2] as { role: 'user'; content: Array<Record<string, unknown>> }
  a[2] = { ...result, content: [...result.content, { type: 'text', text: changed }, { type: 'text', text: done }] } as ApiMsg
  const conv = [...a, ...b, ...c]
  const text = (out: readonly ApiMsg[]) => out.flatMap(blocks).map((x) => String(x.text ?? '')).join('\n')
  const has = (out: readonly ApiMsg[]) => [text(out).includes('changed on disk'), text(out).includes('background task')]
  const drop = [{ action: 'drop' as const, eligible_after: '1 turns' }]
  const at = (p: PartRules, c: Clock = clockOf(conv)) => has(apply(conv, p, c).msgs)
  // With no rule for their kinds, they stay.
  assert.deepEqual(at({}), [true, true])
  assert.deepEqual(at({ file_read_calls: drop }), [false, true])
  assert.deepEqual(at({ shell_calls: drop }), [true, false])
  // Other tool calls' rules don't reach them.
  assert.deepEqual(at({ other_tool_calls: drop }), [true, true])
  // Not before they're due.
  assert.deepEqual(at(allCalls(drop), { requests: 1, turns: 1 }), [true, true])
  // Only drops by requests or turns: a note has no call to stub and no token
  // count of its own.
  assert.deepEqual(at(allCalls([{ action: 'stub', eligible_after: '0 requests' }])), [true, true])
  assert.deepEqual(at(allCalls([{ action: 'drop', eligible_after: '0 tokens' }])), [true, true])
  // The committed policy drops both.
  assert.deepEqual(at(committed), [false, false])
})

test('a user message holding only due notes is cut to a stub, and a note beside a prompt goes', () => {
  const done = (n: number) => `<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\nBackground task ${n} finished with a long report of what it did.\n</system-reminder>`
  const shapes: Array<ApiMsg['content']> = [
    [{ type: 'text', text: done(1) }],
    [{ type: 'text', text: done(1) }, { type: 'text', text: done(2) }],
    done(1),
  ]
  for (const content of shapes) {
    const [a, b, c, d] = [1, 2, 3, 4].map((n) => turn(n, 'Bash', { command: 'ls' }))
    b[0] = { role: 'user', content: [{ type: 'text', text: done(3) }, { type: 'text', text: 'prompt 2' }] }
    const alone: ApiMsg = { role: 'user', content }
    const noted: ApiMsg = { role: 'assistant', content: [{ type: 'text', text: 'noted' }] }
    const conv = [...a.slice(0, -1), alone, noted, ...b, ...c, ...d]
    const out = apply(conv, committed, clockOf(conv)).msgs
    const text = out.flatMap(blocks).map((x) => String(x.text ?? '')).join('\n')
    assert.ok(!text.includes('Background task'), JSON.stringify(content))
    // Every message stays, in its place and non-empty, so roles alternate as
    // before; the lone notes leave one stub of their bytes, in the same shape.
    const roles = out.map((m) => m.role).filter((r) => r !== 'system')
    assert.ok(roles.every((r, j) => r === (j % 2 ? 'assistant' : 'user')), roles.join())
    assert.ok(out.every((m) => blocks(m).some((x) => String(x.text ?? x.content ?? x.thinking ?? x.id ?? '').length)))
    const stubbed = out.find((m) => m.role === 'user' && blocks(m).some((x) => STUB.test(String(x.text))))!
    assert.equal(typeof stubbed.content, typeof content)
    assert.equal(blocks(stubbed).length, 1)
    assert.equal(out.indexOf(stubbed), out.findIndex((m) => blocks(m).some((x) => x.text === 'noted')) - 1)
    // Beside a prompt, the note goes and the prompt stays as it was.
    assert.ok(out.some((m) => m.role === 'user' && blocks(m).length === 1 && blocks(m)[0].text === 'prompt 2'))
  }
})

test('a read reaches back from its breakpoint by the items between, joined ones not counted', () => {
  const p = (breakpoint: boolean, joined = false) => ({ prefix: '', size: 1, breakpoint, joined })
  const pos = [p(false), p(false), p(false, true), p(false), p(true)]
  assert.equal(reachOf(pos, 4), 0, 'entry on the breakpoint')
  assert.equal(reachOf(pos, 3), 1)
  assert.equal(reachOf(pos, 1), 2, 'the joined item between is not counted')
})
