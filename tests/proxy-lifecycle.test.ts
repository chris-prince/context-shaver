import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'

const ROOT = path.join(import.meta.dirname, '..')

type Event = {
  time: string, run: string, event: string, pid: number, port: number,
  revision?: string, reason?: string, code?: number | null, signal?: string | null,
}

async function start(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'shaver-lifecycle-'))
  const file = path.join(dir, 'lifecycle.jsonl')
  // No live services: the test uses only the proxy's local shutdown API and no
  // model request. The port and all runtime state are isolated from the user.
  const watcher = spawn(process.execPath, [path.join(ROOT, 'src/watch-proxy.ts'), file, 'test-revision', 'restart',
    '--port', '0', '--dir', dir, '--policy', path.join(ROOT, 'policy.stock.json'), '--no-price-feed',
    '--upstream', 'http://127.0.0.1:1'], { stdio: 'ignore', env: { ...process.env, SHAVER_MODE: 'passthrough' } })
  const exited = once(watcher, 'exit')
  t.after(async () => {
    if (watcher.exitCode === null && watcher.signalCode === null) watcher.kill('SIGTERM')
    await exited
    rmSync(dir, { force: true, recursive: true })
  })
  const events = (): Event[] => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  for (let i = 0; i < 150; ++i) {
    const ready = events().find(e => e.event === 'ready')
    if (ready) return { ready, events, exited }
    if (watcher.exitCode !== null) break
    await pause(20)
  }
  assert.fail('The isolated proxy did not record readiness')
}

test('a planned drain records the same process from launch to exit', { timeout: 6000 }, async t => {
  const { ready, exited, events } = await start(t)
  const stop = await fetch(`http://127.0.0.1:${ready.port}/shaver/shutdown`, {
    method: 'POST', headers: { 'x-shaver': 'drain' },
  })
  assert.equal(await stop.text(), 'draining\n')
  await exited
  const log = events()
  assert.deepEqual(log.map(e => e.event), ['launch', 'spawned', 'ready', 'drain_requested', 'drained', 'exit'])
  assert(log.every(e => e.run === ready.run && Number.isFinite(Date.parse(e.time))))
  assert.deepEqual([log[0].revision, log[0].reason], ['test-revision', 'restart'])
  assert.deepEqual([log.at(-1)?.pid, log.at(-1)?.code, log.at(-1)?.signal], [ready.pid, 0, null])
})

test('the parent records SIGKILL when the proxy cannot log its own exit', { timeout: 6000 }, async t => {
  const { ready, exited, events } = await start(t)
  process.kill(ready.pid, 'SIGKILL')
  await exited
  const log = events()
  assert.deepEqual(log.map(e => e.event), ['launch', 'spawned', 'ready', 'exit'])
  assert.deepEqual([log.at(-1)?.pid, log.at(-1)?.code, log.at(-1)?.signal], [ready.pid, null, 'SIGKILL'])
})

test('a detached Node survives cleanup of its launcher process group', { timeout: 6000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'shaver-detach-'))
  const pidFile = path.join(dir, 'pid')
  let pid: number | undefined
  t.after(() => {
    if (pid) process.kill(pid, 'SIGTERM')
    rmSync(dir, { force: true, recursive: true })
  })
  const script = 'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)'
  const launcher = spawn(path.join(ROOT, 'bin/node-wrapper'), ['--nohup', path.join(dir, 'log'), '-e', script, pidFile], {
    detached: true, stdio: 'ignore',
  })
  assert.deepEqual(await once(launcher, 'exit'), [0, null])
  for (let i = 0; i < 100 && !existsSync(pidFile); ++i) await pause(20)
  pid = Number(readFileSync(pidFile, 'utf8'))
  assert(Number.isSafeInteger(pid) && pid > 1)
  assert(launcher.pid)
  try {
    process.kill(-launcher.pid, 'SIGKILL')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
  await pause(50)
  assert.doesNotThrow(() => process.kill(pid!, 0))
})
