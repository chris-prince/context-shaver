import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bornFrom, bornOf, compactedSince, costLines, describe, estimate, isCompaction, isSideRequest, observe, render, splitShaved, textTokens, withoutSideRequest, type Stats } from '../src/stats.ts'
import { clockOf, SUMMARY_HEAD, type ApiMsg } from '../src/items.ts'

const ends = { tools: 0, reasoning: 0 }
const body = (messages: ApiMsg[]) => ({ model: 'm', messages, system: 'sys', tools: [{ name: 'Bash' }] })
const sum = (s: Stats) => s.messages.reduce((n, p) => n + s.tokens[p.key], 0) + s.tokens[s.defs.key]

test('a request adds up to its count; a new reply costs its answer\'s output', () => {
  const prompt: ApiMsg = { role: 'user', content: 'hi' }
  let s = observe(undefined, describe(body([prompt]), ends, '2026-10-11T10:00:00Z'), 1000, 40)
  assert.equal(sum(s), 1000)
  const reply: ApiMsg = { role: 'assistant', content: [{ type: 'text', text: 'hello there' }] }
  const next: ApiMsg = { role: 'user', content: 'more' }
  s = observe(s, describe(body([prompt, reply, next]), ends, '2026-10-11T10:01:00Z'), 1100, 0)
  assert.equal(sum(s), 1100)
  assert.equal(s.tokens[s.messages[1].key], 40)
  assert.equal(s.tokens[s.messages[2].key], 60)
  assert.equal(s.requests, 2)
})

test('a reply whose output is over what the request grew by gives back the excess', () => {
  const prompt: ApiMsg = { role: 'user', content: 'hi' }
  let s = observe(undefined, describe(body([prompt]), ends, '2026-10-11T10:00:00Z'), 1000, 40)
  const reply: ApiMsg = { role: 'assistant', content: [{ type: 'text', text: 'hello there' }] }
  const next: ApiMsg = { role: 'user', content: 'ok' }
  s = observe(s, describe(body([prompt, reply, next]), ends, '2026-10-11T10:01:00Z'), 1030, 0)
  assert.equal(sum(s), 1030)
  assert.equal(s.tokens[s.messages[1].key], 30)
  assert.equal(s.tokens[s.messages[2].key], 0)
})

test('a part a side request left out keeps its count when it comes back', () => {
  const a: ApiMsg = { role: 'user', content: 'a' }
  const b: ApiMsg = { role: 'assistant', content: [{ type: 'text', text: 'b' }] }
  const c: ApiMsg = { role: 'user', content: 'c' }
  let s = observe(undefined, describe(body([a, b, c]), ends, '2026-10-11T10:00:00Z'), 900, 0)
  const counted = s.tokens[s.messages[2].key]
  s = observe(s, describe(body([a]), ends, '2026-10-11T10:00:01Z'), s.tokens[s.messages[0].key] + s.tokens[s.defs.key], 0)
  s = observe(s, describe(body([a, b, c]), ends, '2026-10-11T10:00:02Z'), 900, 0)
  assert.equal(s.tokens[s.messages[2].key], counted)
})

test('a side request is told apart by its last message, unless the headers say', () => {
  const a: ApiMsg = { role: 'user', content: 'a' }
  const b: ApiMsg = { role: 'assistant', content: [{ type: 'text', text: 'b' }] }
  const suggest: ApiMsg = { role: 'user', content: '[SUGGESTION MODE: Suggest what the user might naturally type next]' }
  assert.equal(isSideRequest([a, b, suggest]), true)
  assert.equal(isSideRequest([a, b, { role: 'user', content: [{ type: 'text', text: '[SUGGESTION MODE: …]' }] }]), true)
  assert.equal(isSideRequest([a, b, { role: 'user', content: 'The user stepped away and is coming back. Recap the session.' }]), true)
  assert.equal(isSideRequest([a, b, { role: 'user', content: 'what is [SUGGESTION MODE:]?' }]), false)
  assert.equal(isSideRequest([a, b]), false)
  // What the headers say wins over the wording.
  assert.equal(isSideRequest([a, b, suggest], false), false)
  assert.equal(isSideRequest([a, b, { role: 'user', content: 'Summarize the conversation.' }], true), true)
})

test("Claude Code's compaction is told apart by its ask, wherever it sits in the last message, unless the headers say", () => {
  const a: ApiMsg = { role: 'user', content: 'a' }
  const b: ApiMsg = { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Read', input: {} }] }
  const opens = 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\n- Do NOT use Read, …\n'
  const ask = { type: 'text', text: opens + 'This conversation is being compacted. … inside <summary></summary> tags …' }
  // After tool results, as when it comes mid-turn; after a prompt, as when it comes with one.
  const midTurn: ApiMsg = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'r' }, ask] }
  const withPrompt: ApiMsg = { role: 'user', content: [{ type: 'text', text: 'go on' }, ask] }
  for (const last of [midTurn, withPrompt]) {
    assert.equal(isCompaction([a, b, last]), true)
    assert.equal(isSideRequest([a, b, last]), true)
  }
  assert.equal(isCompaction([a, b, { role: 'user', content: 'what does "CRITICAL: Respond with TEXT ONLY." mean?' }]), false)
  // The opening line on its own, or with a summary asked for but no compaction said, is some other ask.
  assert.equal(isCompaction([a, b, { role: 'user', content: opens + 'List the files.' }]), false)
  assert.equal(isCompaction([a, b, { role: 'user', content: opens + 'Answer in a <summary> block.' }]), false)
  assert.equal(isCompaction([a, { role: 'assistant', content: [ask] }]), false)
  assert.equal(isCompaction([a, b, midTurn], false), false)
  assert.equal(isCompaction([a, b, { role: 'user', content: 'Summarize.' }], true), true)
})

test('a prompt suggestion does not end the turn before it', () => {
  const p1: ApiMsg = { role: 'user', content: 'one' }
  const r1: ApiMsg = { role: 'assistant', content: [{ type: 'text', text: 'done' }] }
  const p2: ApiMsg = { role: 'user', content: 'two' }
  const r2: ApiMsg = { role: 'assistant', content: [{ type: 'text', text: 'started a task' }] }
  const ask: ApiMsg = { role: 'user', content: '[SUGGESTION MODE: Suggest what the user might naturally type next]' }
  const turn2 = clockOf([p1, r1, p2])
  assert.deepEqual(clockOf(withoutSideRequest([p1, r1, p2, r2, ask])), { ...turn2, requests: 1 })
  // A background task's notice resumes the agent within the same turn.
  const notice: ApiMsg = { role: 'user', content: '<system-reminder>\nA background task finished.\n</system-reminder>' }
  assert.deepEqual(clockOf(withoutSideRequest([p1, r1, p2, r2, notice])), clockOf(withoutSideRequest([p1, r1, p2, r2, ask])))
  // A side request whose last message is no prompt, such as a tool result,
  // keeps it: only a prompt would start a turn.
  const result: ApiMsg = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'x' }] }
  assert.equal(withoutSideRequest([p1, r1, p2, r2, result], true).length, 5)
  assert.equal(withoutSideRequest([p1, r1, p2, r2, { role: 'user', content: 'Summarize.' }], true).length, 4)
  // A typed prompt ends it.
  assert.equal(clockOf([p1, r1, p2, r2, { role: 'user', content: 'three' }]).turns, turn2.turns + 1)
})

test('a loaded tool counts with the message that loads it, once, even when deferred later', () => {
  const big = { name: 'Big', description: 'x'.repeat(4000) }
  const prompt: ApiMsg = { role: 'user', content: 'hi' }
  const call: ApiMsg = { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'ToolSearch', input: {} }] }
  const result: ApiMsg = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'tool_reference', tool_name: 'Big' }] }] }
  const sent = (tools: object[]) => describe({ model: 'm', messages: [prompt, call, result], system: 'sys', tools }, ends, '2026-10-11T10:00:00Z')
  const first = sent([{ name: 'Bash' }, big])
  assert.equal(first.messages[2].kinds.toolsLoaded, JSON.stringify(big).length)
  let s = observe(undefined, first, 3000, 0)
  const loaded = s.tokens[s.messages[2].key]
  // Deferring the tool changes only the base; the message keeps its count.
  s = observe(s, sent([{ name: 'Bash' }, { ...big, defer_loading: true }]), 1900, 0)
  assert.equal(s.tokens[s.messages[2].key], loaded)
  assert.equal(sum(s), 1900)
})

test('render prints the stats from the state alone', () => {
  const s = observe(undefined, describe(body([{ role: 'user', content: 'hi' }]), ends, '2026-10-11T10:00:00Z'), 1000, 0)
  const out = render(s, 'session')
  assert.match(out, /^Session: session\nModel: m\n/)
  // Model m has no price, so there is no cost to break down, and the
  // warnings at the bottom say so.
  assert.match(out, /1 request across 1 turn, spanning 0m\n\nContext Details\n\n  1,000 total tokens\n\n  Base/)
  assert.match(out, /\n  Base +[\d,]+ +\( *\d+%\)\n  Session's fixed overhead\. Above 15k\? Run `shaver optimize`\./)
  assert.match(out, /\n  Conversation +[\d,]+ .*\n  Earlier turns.*\n    by type:\n      user .*\n      sysmsg-unrecognized +0 .*\n    by age:\n      today .*\n\n    0 summary creation requests\n\n  Frontier/)
  // m isn't in the table, so its trims are on default settings too; the
  // warning's second line is indented under its first's text.
  const flat = (t: string) => t.replace(/\n    /g, ' ')
  assert.match(flat(out), /\n  Frontier +0 +\( 0%\)\n  Recent turns, not yet eligible to trim\. Okay if large\.\n\nWARNINGS\n\n  - NO PRICE FOR m: this conversation's costs and savings aren't being counted\. Shaver doesn't know this model either, so it may trim it inefficiently\.$/)
  // Estimated stats warn too, and the model's warning comes before the
  // caller's; a priced model has none.
  assert.match(render(s, 'session', true), /WARNINGS\n\n  - NO PRICE FOR m:/)
  assert.match(flat(render(s, 'session', false, undefined, undefined, undefined, [], ['w'])), /trim it inefficiently\.\n  - w$/)
  assert.doesNotMatch(render({ ...s, model: 'claude-opus-4-7' }, 'session'), /WARNINGS/)
  // A model in the table with no price for its host only lacks costs.
  assert.match(flat(render({ ...s, model: 'deepseek/deepseek-v4.1-flash', provider: 'nowhere' }, 'session')), /\n\nWARNINGS\n\n  - NO PRICE FOR deepseek\/deepseek-v4\.1-flash \(provider: nowhere\): this conversation's costs and savings aren't being counted\.$/)
  // No warning line is wider than the overhead line, but for a word too
  // long to break.
  const long = 'x'.repeat(70)
  const wide = render(s, 'session', false, undefined, undefined, undefined, [], ['a '.repeat(80) + 'end', `word ${long} end`])
  const width = wide.split('\n').find((l) => l.includes('Run `shaver optimize`.'))!.length
  // Every line but one holding a word too long to break fits.
  for (const line of wide.slice(wide.indexOf('WARNINGS')).split('\n')) if (!line.includes(long)) assert.ok(line.length <= width, line)
  assert.match(wide, /\n    x{70}\n    end$/)
})

test('render names the provider only when a request pins one', () => {
  const pinned = observe(undefined, describe({ ...body([{ role: 'user', content: 'hi' }]), provider: 'deepinfra' }, ends, '2026-10-11T10:00:00Z'), 1000, 0)
  assert.match(render(pinned, 'session'), /^Session: session\nModel: m\nContext Window: \(unknown\)\nProvider: deepinfra\n\n/)
})

test("render gives the client's context window, saying when it is guessed from the model", () => {
  const sent = describe(body([{ role: 'user', content: 'hi' }]), ends, '2026-10-11T10:00:00Z')
  assert.match(render(observe(undefined, { ...sent, window: 200_000 }, 1000, 0), 'session'), /^Session: session\nModel: m\nContext Window: 200,000 tokens\n\n/)
  assert.match(render(observe(undefined, { ...sent, window: 1_000_000, windowGuessed: true }, 1000, 0), 'session'), /^Session: session\nModel: m\nContext Window: 1,000,000 tokens \(guessing\)\n\n/)
  // Where the harness's window can't be worked out, the line says so.
  assert.match(render(observe(undefined, sent, 1000, 0), 'session'), /^Session: session\nModel: m\nContext Window: \(unknown\)\n\n/)
})

test('Base lists the system prompt, the tools and the preamble\'s sections, by name', () => {
  const preamble: ApiMsg = { role: 'system', content: '# Environment\nmacOS\nThe following skills are available:\n' + '- skill: does things\n'.repeat(20) }
  const s = observe(undefined, describe(body([preamble, { role: 'user', content: 'hi' }]), ends, '2026-10-11T10:00:00Z'), 1000, 0)
  const base = render(s, 'session').split('\n\n').find((b) => b.startsWith('  Base'))!.split('\n').slice(2).map((l) => l.replace(/ +[\d,]+ +\( *\d+%\)$/, ''))
  assert.deepEqual(base, ['    other', '    skills', '    system-prompt', '    tools'])
})

test("Base splits the tools in full into those the harness always loads and the rest, for every harness; unknown, they stay one row", () => {
  const rowsOf = (s: Stats) => Object.fromEntries(render(s, 'session').split('\n\n').find((b) => b.startsWith('  Base'))!.split('\n').slice(2).map((l) => [l.trim().split(/ +/)[0], Number(l.match(/([\d,]+) +\(/)![1].replace(/,/g, ''))]))
  const desc = (d: string) => 'x'.repeat(d === 'big' ? 3000 : 1000)
  const tools = [
    { name: 'Bash', description: desc('big') },
    { name: 'WebFetch', description: desc('') },
    { name: 'Agent', description: desc(''), defer_loading: true },
    { name: 'functions.exec', description: desc('') },
    { type: 'tool_search', description: desc('') },
  ]
  const req = (always?: readonly string[]) => observe(undefined, describe({ model: 'm', messages: [{ role: 'user', content: 'hi' }], system: 'sys', tools }, ends, '2026-10-11T10:00:00Z', false, undefined, always), 4000, 0)
  // Claude Code: Bash; a deferred tool counts in neither.
  const claude = req(['ToolSearch', 'Skill', 'Bash', 'Edit', 'Read', 'Write'])
  assert.equal(claude.defs.toolsAlways, JSON.stringify(tools[0]).length + JSON.stringify(tools[4]).length)
  const rows = rowsOf(claude)
  const bytes = (ts: object[]) => ts.reduce((n, t) => n + JSON.stringify(t).length, 0)
  const ratio = bytes([tools[0], tools[4]]) / bytes([tools[1], tools[3]])
  assert.ok(Math.abs(rows['tools-always-loaded'] / rows['tools-optional'] - ratio) < 0.01 && !('tools' in rows), JSON.stringify(rows))
  // Codex: its exec, and the tool_search type whatever its name.
  assert.equal(req(['functions.exec', 'functions.wait']).defs.toolsAlways, JSON.stringify(tools[3]).length + JSON.stringify(tools[4]).length)
  // OpenCode keeps none loaded but the search type; unknown, no split.
  assert.equal(req([]).defs.toolsAlways, JSON.stringify(tools[4]).length)
  const unknown = rowsOf(req())
  assert.ok(unknown.tools > 0 && !('tools-optional' in unknown))
  // The rows add up to the base either way.
  const total = (r: Record<string, number>) => Object.values(r).reduce((a, b) => a + b, 0)
  assert.ok(Math.abs(total(rows) - total(unknown)) <= 2)
})

test("Base shows the skills the proxy shortened as skills-shaved, Claude Code's from the preamble and Codex's from the system", () => {
  const baseOf = (s: Stats) => Object.fromEntries(render(s, 'session').split('\n\n').find((b) => b.startsWith('  Base'))!.split('\n').slice(2).map((l) => [l.trim().split(/ +/)[0], Number(l.match(/([\d,]+) +\(/)![1].replace(/,/g, ''))]))
  // Claude Code's system has a skills section of its own, which stays.
  const preamble: ApiMsg = { role: 'system', content: 'The following skills are available:\n' + '- skill: does things\n'.repeat(20) }
  const claude = describe(body([preamble, { role: 'user', content: 'hi' }]), ends, '2026-10-11T10:00:00Z')
  claude.defs.sections = { 'system-prompt': 300, skills: 100 }
  const listed = claude.messages[0].kinds['system:skills']
  splitShaved(claude, 200)
  assert.deepEqual(claude.defs.sections, { 'system-prompt': 300, skills: 100 })
  assert.equal(claude.messages[0].kinds['system:skills'], listed - 200)
  assert.equal(claude.messages[0].kinds['system:skills-shaved'], 200)
  // Counted by kind, the part's tokens split as its bytes do.
  const s = observe(undefined, claude, 2000, 0, { messages: [listed, undefined], kinds: [{ 'system:skills': listed }, undefined] })
  assert.equal(s.messages[0].counted!['system:skills-shaved'], 200)
  assert.ok(baseOf(s)['skills-shaved'] > 0)
  // Codex's list is in the system until a compaction.
  const codex = describe(body([{ role: 'user', content: 'hi' }]), ends, '2026-10-11T10:00:00Z')
  codex.defs.sections = { 'system-prompt': 300, skills: 500 }
  splitShaved(codex, 200)
  assert.deepEqual(codex.defs.sections, { 'system-prompt': 300, skills: 300, 'skills-shaved': 200 })
  assert.ok(baseOf(observe(undefined, codex, 2000, 0))['skills-shaved'] > 0)
  // Stats saved under the older name show the new one.
  const old = observe(undefined, codex, 2000, 0)
  old.defs.sections = { 'system-prompt': 300, skills: 300, 'skills-trimmed': 200, 'tools-deferred': 100 }
  assert.ok(baseOf(old)['skills-shaved'] > 0 && !('skills-trimmed' in baseOf(old)))
  assert.ok(baseOf(old)['deferred-tools-list'] > 0 && !('tools-deferred' in baseOf(old)))
})

test('before any request is answered, the request is estimated from its bytes', () => {
  const s = estimate(describe(body([{ role: 'user', content: 'hi' }]), ends, '2026-10-11T10:00:00Z'))
  assert.ok(s.inputTokens > 0)
  assert.equal(Math.round(sum(s)), s.inputTokens)
  const out = render(s, 'session', true)
  assert.match(out, /0 requests across 0 turns, spanning 0m\n\nContext Details \(estimated\)\n\n  [\d,]+ total tokens\n\n/)
})

test('the summaries line counts summary creation requests by what became of them, none as 0', () => {
  const s = estimate(describe(body([{ role: 'user', content: 'hi' }]), ends, '2026-10-11T10:00:00Z'))
  // Under the conversation's rows, set off by a blank line on each side.
  const none = { applied: 0, pending: 0, errors: 0, empty: 0, dropped: 0 }
  // Applied and pending always; empty, errors and dropped only where there are some.
  assert.match(render(s, 'session', true, undefined, { ...none, applied: 1 }), /\n\n    1 summary creation request\n      1 applied, 0 pending\n\n  Frontier/)
  assert.match(render(s, 'session', true, undefined, { ...none, applied: 10, pending: 1, dropped: 2 }), /\n\n    13 summary creation requests\n      10 applied, 1 pending, 2 dropped\n\n  Frontier/)
  assert.match(render(s, 'session', true, undefined, { ...none, applied: 3, errors: 1, empty: 2, dropped: 1 }), /\n      3 applied, 0 pending, 2 empty, 1 error, 1 dropped\n/)
  assert.match(render(s, 'session', true, undefined, { ...none, errors: 2 }), /\n      0 applied, 0 pending, 2 errors\n/)
  assert.match(render(s, 'session', true), /\n\n    0 summary creation requests\n\n  Frontier/)
  // The last that gave no record says how.
  assert.match(render(s, 'session', true, undefined, { ...none, applied: 1, errors: 1, failed: { time: '2026-11-04T10:00:00Z', outcome: 'rejected', reason: 'no-ends-before' } }), /\n      1 applied, 0 pending, 1 error\n      last failed: rejected, no-ends-before, 2026-11-04 \d\d:00 \S+\n\n  Frontier/)
})

test('an advance removes what the earlier messages cost less what they cost now', () => {
  const a: ApiMsg = { role: 'user', content: 'a'.repeat(400) }
  const b: ApiMsg = { role: 'assistant', content: [{ type: 'text', text: 'b'.repeat(400) }] }
  const c: ApiMsg = { role: 'user', content: 'c' }
  let s = observe(undefined, describe(body([a, b, c]), ends, '2026-10-11T10:00:00Z'), 1000, 0)
  const before = s.messages.reduce((n, p) => n + s.tokens[p.key], 0)
  const stub: ApiMsg = { role: 'assistant', content: [{ type: 'text', text: 'b' }] }
  const d: ApiMsg = { role: 'user', content: 'd' }
  // Side requests drop messages too; only an advance counts.
  assert.equal(observe(s, describe(body([a]), ends, '2026-10-11T10:00:30Z'), 500, 0).removedTokens, 0)
  s = observe(s, describe(body([a, stub, c, d]), ends, '2026-10-11T10:01:00Z', true), 900, 0)
  const kept = s.messages.slice(0, 3).reduce((n, p) => n + s.tokens[p.key], 0)
  assert.equal(s.removedTokens, before - kept)

  // The client's compaction leaves nothing taken out, on an advance too, and
  // says so for that request alone.
  for (const advanced of [false, true]) {
    const after = observe(s, { ...describe(body([a, { role: 'user', content: 'summary' }]), ends, '2026-10-11T10:02:00Z', advanced), compacted: true }, 300, 0)
    assert.deepEqual([after.removedTokens, after.compacted], [0, true])
    assert.equal(observe(after, describe(body([a, { role: 'user', content: 'summary' }, d]), ends, '2026-10-11T10:03:00Z'), 320, 0).compacted, undefined)
  }
})

test('a prompt suggestion counts its trim but not itself as a request or turn', () => {
  const a: ApiMsg = { role: 'user', content: 'a'.repeat(400) }
  const b: ApiMsg = { role: 'assistant', content: [{ type: 'text', text: 'b'.repeat(400) }] }
  const c: ApiMsg = { role: 'user', content: 'c' }
  const s1 = observe(undefined, describe(body([a, b, c]), ends, '2026-10-11T10:00:00Z'), 1000, 0)
  const before = s1.messages.reduce((n, p) => n + s1.tokens[p.key], 0)
  const stub: ApiMsg = { role: 'assistant', content: [{ type: 'text', text: 'b' }] }
  const ask: ApiMsg = { role: 'user', content: '[SUGGESTION MODE: Suggest what the user might naturally type next]'.repeat(20) }
  const s2 = observe(s1, { ...describe(body([a, stub, c, ask]), ends, '2026-10-11T10:00:10Z', true), suggestion: true }, 900, 10)
  assert.deepEqual([s2.requests, s2.turns, s2.suggestion], [1, s1.turns, true])
  assert.equal(s2.removedTokens, before - s2.messages.slice(0, 3).reduce((n, p) => n + s2.tokens[p.key], 0))
  // The next request leaves the suggestion's message out, and isn't
  // taking it out.
  const d: ApiMsg = { role: 'user', content: 'd' }
  const s3 = observe(s2, describe(body([a, stub, c, d]), ends, '2026-10-11T10:01:00Z', true), 700, 0)
  assert.deepEqual([s3.requests, s3.turns, s3.suggestion, s3.removedTokens], [2, s1.turns + 1, false, s2.removedTokens])
})

test('records show as their own type, each dated by the first message it covers', () => {
  const [a, c, e, g]: ApiMsg[] = ['a', 'c', 'e', 'g'].map((t) => ({ role: 'user', content: t }))
  const [b, d, f]: ApiMsg[] = ['b', 'd', 'f'].map((t) => ({ role: 'assistant', content: [{ type: 'text', text: t }] }))
  let s = observe(undefined, describe(body([a, b, c]), ends, '2026-10-08T10:00:00Z'), 1000, 0)
  s = observe(s, describe(body([a, b, c, d, e]), ends, '2026-10-11T10:00:00Z'), 1000, 0)
  s = observe(s, describe(body([a, b, c, d, e, f, g]), ends, '2026-10-13T09:00:00Z'), 1000, 0)
  // Two records, of turns 1-2 (from b) and turn 3 (from e).
  const record = (text: string): ApiMsg => ({ role: 'assistant', content: [{ type: 'text', text: `${SUMMARY_HEAD}\n\n${text}` }] })
  const sent = describe(body([a, record('turns 1-2'), record('turn 3'), g]), ends, '2026-10-13T10:00:00Z', true)
  sent.messages[1].born = bornOf(s, b)
  sent.messages[2].born = bornOf(s, e)
  s = observe(s, sent, 900, 0)
  const out = render(s, 'k', false)
  assert.match(out, /^ +summary /m)
  assert.doesNotMatch(out, /^ +assistant /m)
  assert.match(out, /^ +2 days ago .*\n +5 days ago /m)
})

test('a message sent trimmed, with no lineage, is dated by the first message after it with a date', () => {
  const prompt: ApiMsg = { role: 'user', content: 'go' }
  const reply: ApiMsg = { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm', signature: 's' }, { type: 'text', text: 'done' }] }
  const next: ApiMsg = { role: 'user', content: 'more' }
  // The reply went up without its thinking, so its own key was never seen.
  const s = observe(undefined, describe(body([prompt, { ...reply, content: [reply.content[1]] }, next]), ends, '2026-10-08T10:00:00Z'), 1000, 0)
  assert.equal(bornOf(s, reply), undefined)
  assert.equal(bornFrom(s, [prompt, reply, next], 1), '2026-10-08T10:00:00Z')
})

test("textTokens counts the user's and the assistant's text, and only that", () => {
  const prompt: ApiMsg = { role: 'user', content: 'run it' }
  const call: ApiMsg = { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] }
  const result: ApiMsg = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a\nb\nc'.repeat(50) }] }
  const reply: ApiMsg = { role: 'assistant', content: [{ type: 'text', text: 'done' }] }
  const reminder: ApiMsg = { role: 'user', content: [{ type: 'text', text: '<system-reminder>' + 'r'.repeat(500) + '</system-reminder>' }, { type: 'text', text: 'thanks' }] }
  // Tool calls and results count for nothing, before the frontier or not.
  const sent = describe(body([prompt, call, result, reply, reminder]), { tools: 2, reasoning: 0 }, '2026-10-11T10:00:00Z')
  const tokens = Object.fromEntries(sent.messages.map((p) => [p.key, 100]))
  const out = textTokens(sent, tokens)
  assert.equal(out[0], 100)
  assert.equal(out[3], 100)
  // Of the call and the result, only their messages' wrappers are left, as the stats count them.
  assert.ok(out[1] < 50 && out[2] < 10, `the call's and the result's shares are ${out[1]}, ${out[2]}`)
  // The harness's reminder is not the user's text.
  assert.ok(out[4] < 10, `the reminder's message's share is ${out[4]}`)
  const s = observe(undefined, sent, 1000, 0)
  const frontier = Number(/\n  Frontier +([\d,]+)/.exec(render(s, 'x'))![1].replace(/,/g, ''))
  assert.ok(frontier > 0)
})

test('messages the API counted take its counts, and only the rest share what is left', () => {
  const prompt: ApiMsg = { role: 'user', content: 'hi' }
  let s = observe(undefined, describe(body([prompt]), ends, '2026-10-11T10:00:00Z'), 1000, 40)
  const reply: ApiMsg = { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'x'.repeat(5000) }, { type: 'text', text: 'hello' }] }
  const next: ApiMsg = { role: 'user', content: 'more' }
  s = observe(s, describe(body([prompt, reply, next]), ends, '2026-10-11T10:01:00Z'), 1100, 0, { defs: 900, messages: [100, 47, undefined] })
  assert.equal(sum(s), 1100)
  assert.equal(s.tokens[s.defs.key], 900)
  assert.equal(s.tokens[s.messages[0].key], 100)
  assert.equal(s.tokens[s.messages[1].key], 47)
  assert.equal(s.tokens[s.messages[2].key], 53)
})

test('a saving under half a cent is still listed in the breakdown', () => {
  const c = { without: 0.002, actual: 0.00193, saved: { 'skills-shaved': 0.00006, 'tools-shaved': 0.00001 }, compactions: 0, waitMs: 0 }
  const lines = costLines(c)
  assert.ok(lines.includes('    $0.00 ( 3%) base:skills-shaved <best case>'), lines.join('\n'))
  assert.ok(lines.includes('    $0.00 ( 1%) base:tools-shaved <best case>'), lines.join('\n'))
  assert.ok(!lines.includes('    none yet'))
  assert.ok(costLines({ ...c, saved: {} }).includes('    none yet'))
})

// A reply's thinking counts until the API reports it dropped (binding.ts,
// droppedAt): whether or not a trim came before it, and whether it's dropped
// the first time the reply is sent or later.
test("a reply's thinking counts in its count exactly until the API reports it dropped", () => {
  const prompt: ApiMsg = { role: 'user', content: 'hi '.repeat(100) }
  const reply: ApiMsg = { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'x'.repeat(5000) }, { type: 'text', text: 'hello' }] }
  const next: ApiMsg = { role: 'user', content: 'more' }
  const reply2: ApiMsg = { role: 'assistant', content: [{ type: 'text', text: 'sure' }] }
  const next2: ApiMsg = { role: 'user', content: 'again' }
  const trimmed: ApiMsg = { role: 'user', content: 'hi' }
  const at = (n: number) => `2026-11-18T10:0${n}:00Z`
  const first = observe(undefined, describe(body([prompt]), ends, at(0)), 1000, 2000)
  // [when the drop is reported: never, on the trim, or on the reply's first send]
  for (const when of ['never', 'trim', 'first'] as const) {
    let s = observe(first, describe(body([prompt, reply, next]), ends, at(1)), when === 'first' ? 1100 : 3100, 10, undefined, when === 'first' ? [1] : [])
    const k = s.messages[1].key
    s = observe(s, describe(body([prompt, reply, next, reply2]), ends, at(2)), s.inputTokens + 10, 0, undefined, when === 'first' ? [1] : [])
    // The trim takes about 900 tokens off the prompt, a drop the reply's 2000 of thinking.
    const input = when === 'never' ? 2250 : 250
    s = observe(s, describe(body([trimmed, reply, next, reply2, next2]), ends, at(3), true), input, 0, undefined, when === 'never' ? [] : [1])
    assert.ok(Math.abs(sum(s) - input) < 1e-6, when)
    if (when === 'never') {
      assert.equal(s.tokens[k], 2000, 'never dropped, the reply costs its output')
      assert.ok(k in s.bound)
    } else {
      assert.ok(s.tokens[k] < 2000 * 0.2, `${when}: dropped, its count is ${s.tokens[k]}`)
      assert.ok(!(k in s.bound), when)
    }
    // A drop reported again changes nothing.
    const again = observe(s, describe(body([trimmed, reply, next, reply2, next2]), ends, at(4)), input, 0, undefined, when === 'never' ? [] : [1])
    assert.equal(again.tokens[k], s.tokens[k], when)
  }
})

// Where the API reports the thinking part of the output count, a dropped
// reply costs its output less that, not what its bytes suggest.
test("a dropped reply's thinking comes off its count as the API reported it", () => {
  const prompt: ApiMsg = { role: 'user', content: 'hi '.repeat(100) }
  const reply: ApiMsg = { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'x'.repeat(5000) }, { type: 'text', text: 'hello' }] }
  const next: ApiMsg = { role: 'user', content: 'more' }
  const reply2: ApiMsg = { role: 'assistant', content: [{ type: 'text', text: 'sure' }] }
  const next2: ApiMsg = { role: 'user', content: 'again' }
  const trimmed: ApiMsg = { role: 'user', content: 'hi' }
  const at = (n: number) => `2026-11-18T10:0${n}:00Z`
  // The reply's output, 2000 tokens, is 1900 of thinking.
  const first = observe(undefined, describe(body([prompt]), ends, at(0)), 1000, 2000, undefined, [], 1900)
  // [when the drop is reported: never, on the trim, or on the reply's first send]
  for (const when of ['never', 'trim', 'first'] as const) {
    const drops = (on: boolean) => (on ? [1] : [])
    let s = observe(first, describe(body([prompt, reply, next]), ends, at(1)), when === 'first' ? 1100 : 3100, 10, undefined, drops(when === 'first'))
    const k = s.messages[1].key
    assert.equal(s.tokens[k], when === 'first' ? 100 : 2000, when)
    s = observe(s, describe(body([prompt, reply, next, reply2]), ends, at(2)), s.inputTokens + 10, 0, undefined, drops(when === 'first'))
    const input = when === 'never' ? 2250 : 250
    s = observe(s, describe(body([trimmed, reply, next, reply2, next2]), ends, at(3), true), input, 0, undefined, drops(when !== 'never'))
    assert.ok(Math.abs(sum(s) - input) < 1e-6, when)
    if (when === 'never') {
      assert.equal(s.tokens[k], 2000, 'never dropped, the reply costs its whole output, thinking included')
      assert.equal(s.thinking[k], 1900, 'its thinking count kept for a later drop')
    } else {
      assert.equal(s.tokens[k], 100, when)
      assert.ok(!(k in s.bound) && !(k in s.thinking), when)
    }
    const again = observe(s, describe(body([trimmed, reply, next, reply2, next2]), ends, at(4)), input, 0, undefined, drops(when !== 'never'))
    assert.equal(again.tokens[k], s.tokens[k], `${when}: the next request changes nothing`)
  }
})

test('a compaction is known by its marks: the request before was one, or a compaction item is new; not by the last message going', () => {
  const prompt: ApiMsg = { role: 'user', content: 'fix it' }
  const thought: ApiMsg = { role: 'assistant', content: [{ type: 'thinking', thinking: 'look first' }] }
  const called: ApiMsg = { role: 'assistant', content: [{ type: 'thinking', thinking: 'look first' }, { type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'ls' } }] }
  const sent = (msgs: ApiMsg[], compaction = false) => ({ ...describe(body(msgs), ends, '2026-11-19T07:14:00Z'), ...(compaction && { compaction: true }) })
  // A response that failed after its reasoning: it's sent again, and the next
  // response's call joins it, so the last message before is gone.
  const failed = observe(undefined, sent([prompt, thought]), 1000, 0)
  assert.equal(compactedSince(failed, [prompt, called]), false)
  const asked = observe(failed, sent([prompt, called, { role: 'user', content: 'compact' }], true), 1100, 0)
  assert.equal(asked.compaction, true)
  assert.equal(compactedSince(asked, [prompt, { role: 'user', content: 'summary' }]), true)
  // Codex's /responses/compact isn't journaled as a request; its item, a
  // system message of its own (responses.ts), is new after it.
  const item: ApiMsg = { role: 'system', content: [{ type: 'item', item: { type: 'compaction', encrypted_content: 'x' } }] }
  assert.equal(compactedSince(failed, [prompt, item]), true)
  assert.equal(compactedSince(observe(failed, sent([prompt, item]), 900, 0), [prompt, item, thought]), false)
  assert.equal(compactedSince(undefined, [prompt, item]), false)
})
