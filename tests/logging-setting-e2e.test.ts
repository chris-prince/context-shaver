// Whether a proxy logs step events (server.ts, logStepEvents): a flag given
// overrides the policy's log_step_events, and a policy without it doesn't log.
// bin/run-proxy reads the answer, with what set it, to carry a flag (and only
// a flag) to the proxy that replaces this one.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const ROOT = path.join(import.meta.dirname, '..')
const stock = JSON.parse(readFileSync(path.join(ROOT, 'policy.stock.json'), 'utf8'))

// The logging a proxy reports, run on a policy with `setting` (none: no key).
async function logging(setting: boolean | undefined, flags: string[] = []): Promise<string> {
  const dir = mkdtempSync(path.join(tmpdir(), 'logging-setting-'))
  const policy = path.join(dir, 'policy.json')
  const { log_step_events: _, ...rest } = stock
  writeFileSync(policy, JSON.stringify(setting === undefined ? rest : { ...rest, log_step_events: setting }))
  const env = { ...process.env }
  delete env.SHAVER_SEND_HTTP_HEADERS_WITH_PREFIX
  delete env.SHAVER_MODE
  const child = spawn(process.execPath, [path.join(ROOT, 'src/server.ts'), '--port', '0', '--upstream', 'http://127.0.0.1:1', '--dir', dir, '--no-price-feed', '--policy', policy, ...flags], { stdio: ['ignore', 'ignore', 'pipe'], env })
  const exited = once(child, 'exit')
  try {
    let err = ''
    const url = await new Promise<string>((ok, fail) => {
      child.stderr!.on('data', (c) => {
        err += c
        const m = err.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)
        if (m) ok(m[1])
      })
      child.on('exit', () => fail(new Error(`proxy exited: ${err}`)))
    })
    const r = await fetch(`${url}/shaver/procinfo`, { headers: { 'x-shaver': 'procinfo' } })
    return (await r.text()).match(/^shaver logging: (.*)$/m)![1]
  } finally {
    child.kill()
    await exited
    rmSync(dir, { force: true, recursive: true })
  }
}

test('the policy decides logging, a flag overrides it, and with neither it is off', async () => {
  assert.equal(await logging(true), 'on (policy)')
  assert.equal(await logging(false), 'off (policy)')
  assert.equal(await logging(undefined), 'off (policy)')
  assert.equal(await logging(false, ['--log-step-events']), 'on (flag)')
  assert.equal(await logging(true, ['--no-log-step-events']), 'off (flag)')
})
