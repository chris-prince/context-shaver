import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { afterAnswer, optimizing, pickWords, PICK, SKILLS_NOTE, skillsAsked, skillsText, toolsAsked, toolsText, TOOLS_NOTE, type Proposal } from '../src/optimize.ts'
import { parsePolicy, toolRulesOf } from '../src/policy.ts'
import { harnessOf, type Harness } from '../src/harness.ts'

const skill = (name: string) => ({ name, description: `${name} does a long thing in many words` })
const skills = [skill('alpha'), skill('beta'), skill('gamma')]
const lines = { alpha: 'Alpha line', beta: 'Beta line', gamma: 'Gamma line' }
// A policy file that is `body` beside the default's part rules, which every
// policy lists.
const parts = JSON.parse(readFileSync(new URL('../policy.stock.json', import.meta.url), 'utf8')).conversation_shaver_rules
const file = (body: object) => JSON.stringify({ conversation_shaver_rules: parts, ...body }, null, 2) + '\n'
const rulesIn = (text: string) => parsePolicy(JSON.parse(text))
const stub = (s: { name: string; description: string }, text: string) => ({ name: s.name, action: 'stub', text, replaces: '*' })

const proposal = (over: Partial<Proposal> = {}): Proposal => ({
  key: 'k', asking: 'skills', skills, lines, trimmed: [],
  tools: { harness: harnessOf('claude', {}) as Harness, action: 'defer', names: ['Agent', 'WebFetch'], chosen: [], text: 'TOOLS TABLE' },
  ...over,
})

test('an answer is all, none, keep or item numbers, whatever the case or separators', () => {
  assert.equal(pickWords('All'), 'all')
  assert.equal(pickWords('keep'), 'keep')
  assert.equal(pickWords('1, 3 5'), '1 3 5')
  assert.equal(pickWords('1,3-6 9'), '1 3-6 9')
  assert.equal(pickWords('2 - 4,07'), '2-4 7')
  // Any other reply is an answer too, so it asks again.
  assert.equal(pickWords('trim them'), 'invalid')
  assert.equal(pickWords('1 x'), 'invalid')
  assert.equal(pickWords(' , '), 'invalid')
  assert.equal(pickWords('1-'), '1-')
  assert.equal(pickWords('1-2-3'), '1-2-3')
  assert.equal(pickWords('5-3'), '5-3')
})

test('the skill table numbers every skill and says which are trimmed, then what trimming all saves', () => {
  const text = skillsText(skills, lines, new Set(['beta']), 1000)
  assert.equal(text, [
    'Current status:',
    '',
    '| Skill | Trimmed | Trimmed Description |',
    '| --- | --- | --- |',
    '| 1. alpha | No | Alpha line |',
    '| 2. beta | Yes | Beta line |',
    '| 3. gamma | No | Gamma line |',
    '',
    "Trimming 'all' would save 1,000 more tokens on every request.",
  ].join('\n'))
  assert.doesNotMatch(skillsText(skills, lines, new Set(['alpha', 'beta', 'gamma']), 0), /would save/)
})

test('the tool table says what the tools add and save already, numbers every tool, then what deferring all saves', () => {
  assert.equal(toolsText(['Agent', 'WebFetch'], ['WebFetch'], { own: 1200, blocked: 300, more: 900 }), [
    '2 tools currently add 1,200 tokens on every request.',
    'Shaver already saves 300 additional tokens.',
    'Current status:',
    '',
    '| Tool | Deferred |',
    '| --- | --- |',
    '| 1. Agent | No |',
    '| 2. WebFetch | Yes |',
    '',
    "Deferring 'all' would save 900 more tokens on every request.",
  ].join('\n'))
  assert.match(toolsText(['Agent'], [], { own: 900, blocked: 0, more: 900 }), /^1 tool currently adds 900 tokens on every request\.\nCurrent status:/)
  assert.doesNotMatch(toolsText(['Agent'], ['Agent'], { own: 50, blocked: 850, more: 0 }), /would save/)
})

test("where tools can't be deferred, dropping is offered with a warning, and the question asks which to drop", () => {
  const text = toolsText(['clock.sleep'], [], { own: 40, blocked: 0, more: 40 }, 'drop')
  assert.match(text, /^Codex can't defer tools with ChatGPT sign-in, only drop them\. The model can't use a dropped tool at all, so drop with caution\.\n\n1 tool currently adds 40 tokens on every request\.\nCurrent status:\n\n\| Tool \| Dropped \|\n[^]*Dropping 'all' would save 40 more tokens on every request\.$/)
  const tools = { harness: harnessOf('codex', {}) as Harness, action: 'drop' as const, names: ['clock.sleep'], chosen: [], text }
  const reply = toolsAsked('k', tools)!.reply
  assert.match(reply, /Which tools should be dropped\?/)
  assert.ok(!reply.includes(TOOLS_NOTE))
  const rules = toolRulesOf(rulesIn(afterAnswer(proposal({ asking: 'tools', tools }), 'all', file({}), '/p').text), 'codex')
  assert.deepEqual(rules, [{ name: 'clock.sleep', action: 'drop' }])
})

test('the header counts every skill in the table', () => {
  assert.equal(optimizing(22, { own: 4226, blocked: 1500 }, true), '22 skills currently add 4,226 tokens on every request.\nShaver already saves 1,500 additional tokens.\n\nGenerating optimized skill descriptions...\n\n')
  assert.equal(optimizing(1, { own: 90, blocked: 0 }, true), '1 skill currently adds 90 tokens on every request.\n\nGenerating optimized skill descriptions...\n\n')
  assert.equal(optimizing(1, undefined, true), '1 skill is listed.\n\nGenerating optimized skill descriptions...\n\n')
})

test('the header says nothing of generating when every line is already written', () => {
  assert.equal(optimizing(22, { own: 4226, blocked: 1500 }, false), '22 skills currently add 4,226 tokens on every request.\nShaver already saves 1,500 additional tokens.\n')
})

test('the first question is about tools, if there are any to defer', () => {
  const asked = toolsAsked('k', proposal().tools)!
  assert.equal(asked.reply, `TOOLS TABLE\n\n${TOOLS_NOTE}\n\nWhich tools should be deferred?\n${PICK}`)
  assert.equal(asked.next.asking, 'tools')
  assert.deepEqual(asked.next.skills, [])
  assert.equal(toolsAsked('k', 'No tools to defer.'), undefined)
})

test('the skills question follows, if there are any to trim', () => {
  const asked = skillsAsked(proposal({ asking: 'tools', skills: [], lines: {} }), { text: 'SKILLS TABLE', skills, lines, trimmed: ['beta'] })
  assert.equal(asked.reply, `SKILLS TABLE\n\n${SKILLS_NOTE}\n\nWhich skills should be trimmed?\n${PICK}`)
  assert.equal(asked.next?.asking, 'skills')
  assert.deepEqual(asked.next?.trimmed, ['beta'])
  const none = { text: 'No skills found in this session.', skills: [], lines: {}, trimmed: [] }
  assert.deepEqual(skillsAsked(proposal({ asking: 'tools' }), none), { reply: 'No skills found in this session.' })
})

test('a skill answer puts the lines picked in the policy, and ends', () => {
  const before = file({ skill_shaver_rules: [{ name: '*', action: 'keep' }] })
  const out = afterAnswer(proposal(), '1 3', before, '/p/policy.json')
  assert.deepEqual(rulesIn(out.text).skill_shaver_rules, [stub(skills[0], 'Alpha line'), stub(skills[2], 'Gamma line'), { name: '*', action: 'keep' }])
  assert.equal(out.reply, 'Modified 2 skills in shaver policy file.\n/p/policy.json')
  assert.equal(out.next, undefined)
})

test('an answer turns back the trims it leaves out', () => {
  const before = file({ skill_shaver_rules: [stub(skills[1], 'Beta line'), { name: '*', action: 'keep' }] })
  const out = afterAnswer(proposal({ trimmed: ['beta'] }), 'none', before, '/p')
  assert.deepEqual(rulesIn(out.text).skill_shaver_rules, [{ name: '*', action: 'keep' }])
  assert.match(out.reply, /^Modified 1 skill in/)
})

test('lines for skills this session does not list stay', () => {
  const other = skill('delta')
  const before = file({ skill_shaver_rules: [stub(other, 'Delta line')] })
  const out = afterAnswer(proposal(), 'none', before, '/p')
  assert.equal(out.text, before)
})

test('keep, or picking what is already so, leaves the file as it was', () => {
  const before = file({ skill_shaver_rules: [stub(skills[1], 'Beta line')] })
  assert.equal(afterAnswer(proposal({ trimmed: ['beta'] }), 'keep', before, '/p').text, before)
  assert.equal(afterAnswer(proposal({ trimmed: ['beta'] }), '2', before, '/p').text, before)
})

test('an invalid answer asks again and changes nothing', () => {
  const before = file({})
  for (const answer of ['4', '0', '2-4', '1 99999', '3-2', '2-2-3', '1-', '-1', '1 , -', '1 x', 'trim them', 'keep it']) {
    const out = afterAnswer(proposal(), pickWords(answer), before, '/p')
    assert.equal(out.text, before, answer)
    assert.equal(out.reply, `All numbers must be between 1 and 3. Ranges must be stated as X-Y, smaller number first. Keywords are: all / none / keep.\n\n${SKILLS_NOTE}\n\nWhich skills should be trimmed?\n${PICK}`)
    assert.equal(out.next?.asking, 'skills')
  }
})

test('a range picks every item in it', () => {
  const trimmedBy = (answer: string) => {
    const text = afterAnswer(proposal(), pickWords(answer), file({ skill_shaver_rules: [{ name: '*', action: 'keep' }] }), '/p').text
    return rulesIn(text).skill_shaver_rules!.filter((r) => 'text' in r).map((r) => r.name)
  }
  assert.deepEqual(trimmedBy('1-2'), ['alpha', 'beta'])
  assert.deepEqual(trimmedBy('2-2'), ['beta'])
  assert.deepEqual(trimmedBy('1,2-3'), ['alpha', 'beta', 'gamma'])
})

test('a tool answer writes tool rules, then goes on to skills', () => {
  const before = file({ tool_shaver_rules: { claude: [{ name: 'Bash', action: 'keep' }, { name: '*', action: 'defer' }] } })
  const out = afterAnswer(proposal({ asking: 'tools' }), '2', before, '/p')
  const rules = toolRulesOf(rulesIn(out.text), 'claude')!
  assert.deepEqual(rules.find((r) => r.name === 'Agent'), { name: 'Agent', action: 'keep' })
  assert.deepEqual(rules.at(-1), { name: '*', action: 'defer' })
  assert.equal(out.reply, 'Modified 1 tool in shaver policy file.\n/p')
  assert.equal(out.next?.asking, 'skills')
})

test("a tool answer changes only its harness's rules", () => {
  const codexRules = [{ name: 'clock.sleep', action: 'keep' }]
  const tools = { harness: harnessOf('codex', {}) as Harness, action: 'defer' as const, names: ['clock.sleep'], chosen: [], text: 'T' }
  const before = file({ tool_shaver_rules: { claude: [{ name: 'Agent', action: 'keep' }, { name: '*', action: 'defer' }], codex: codexRules } })
  const all = rulesIn(afterAnswer(proposal({ asking: 'tools', tools }), 'all', before, '/p').text)
  assert.deepEqual(toolRulesOf(all, 'claude'), toolRulesOf(rulesIn(before), 'claude'))
  assert.deepEqual(toolRulesOf(all, 'codex'), [{ name: '*', action: 'defer' }])
  const claudeTools = { ...(proposal().tools as Exclude<Proposal['tools'], string>), chosen: ['WebFetch'] }
  const none = rulesIn(afterAnswer(proposal({ asking: 'tools', tools: claudeTools }), 'none', before, '/p').text)
  assert.deepEqual(toolRulesOf(none, 'codex'), codexRules)
  assert.ok(!toolRulesOf(none, 'claude')!.some((r) => r.name === '*'))
})

test('a tool answer that changes nothing leaves the file as it was', () => {
  const before = file({ tool_shaver_rules: { claude: [{ name: 'WebFetch', action: 'defer' }] } })
  for (const answer of ['keep', '2']) {
    const out = afterAnswer(proposal({ asking: 'tools', tools: { ...(proposal().tools as Exclude<Proposal['tools'], string>), chosen: ['WebFetch'] } }), answer, before, '/p')
    assert.equal(out.text, before, answer)
  }
})

test("with layered files, an answer starts from the rules in effect and writes the list it changes whole into the local file", () => {
  const inForce = rulesIn(file({
    tool_shaver_rules: { claude: [{ name: 'NotebookEdit', action: 'keep' }, { name: '*', action: 'defer' }], codex: [{ name: '*', action: 'defer' }] },
    skill_shaver_rules: [{ name: 'org-*', action: 'drop' }],
  }))
  const local = '{\n  "conversation_shaver_rules": { "reasoning": [] }\n}\n'
  const tools = JSON.parse(afterAnswer(proposal({ asking: 'tools' }), '2', local, '/p', inForce).text)
  assert.deepEqual(tools, { conversation_shaver_rules: { reasoning: [] }, tool_shaver_rules: { claude: [{ name: 'Agent', action: 'keep' }, { name: 'NotebookEdit', action: 'keep' }, { name: '*', action: 'defer' }] } })
  const skillsOut = JSON.parse(afterAnswer(proposal(), '1', '{}\n', '/p', inForce).text)
  assert.deepEqual(skillsOut, { skill_shaver_rules: [stub(skills[0], 'Alpha line'), { name: 'org-*', action: 'drop' }] })
})

test('a skill answer that changes nothing says so', () => {
  assert.equal(afterAnswer(proposal(), 'keep', file({}), '/p').reply, 'Modified 0 skills in shaver policy file.\n/p')
})
