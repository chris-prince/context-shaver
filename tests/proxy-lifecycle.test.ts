import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'

const ROOT = path.join(import.meta.dirname, '..')
// These proxies send no gateway headers, whatever the shell running the tests
// sets: with them, a proxy exits on SIGTERM with code 143, not by the signal.
delete process.env.SHAVER_SEND_HTTP_HEADERS_WITH_PREFIX

type Event = {
  time: string, run: string, event: string, pid: number, port: number,
  version?: string, reason?: string, code?: number | null, signal?: string | null,
}

async function start(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'shaver-lifecycle-'))
  const file = path.join(dir, 'lifecycle.jsonl')
  // No live services: the test uses only the proxy's local shutdown API and no
  // model request. The port and all runtime state are isolated from the user.
  const watcher = spawn(path.join(ROOT, 'bin/watch-proxy'), [file, 'restart', process.execPath, path.join(ROOT, 'src/server.ts'),
    '--port', '0', '--dir', dir, '--policy', path.join(ROOT, 'policy.stock.json'), '--no-price-feed',
    '--upstream', 'http://127.0.0.1:1'], { stdio: 'ignore', env: { ...process.env, SHAVER_MODE: 'passthrough' } })
  const exited = once(watcher, 'exit')
  let proxyPid: number | undefined
  t.after(async () => {
    // Politely first; a watcher that ignores it mustn't hang the run.
    if (watcher.exitCode === null && watcher.signalCode === null) watcher.kill('SIGTERM')
    const timer = setTimeout(() => {
      for (const pid of [watcher.pid, proxyPid]) try { if (pid) process.kill(pid, 'SIGKILL') } catch {}
    }, 2000)
    await exited
    clearTimeout(timer)
    rmSync(dir, { force: true, recursive: true })
  })
  const events = (): Event[] => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  for (let i = 0; i < 150; ++i) {
    const ready = events().find(e => e.event === 'ready')
    if (ready) {
      proxyPid = ready.pid
      return { ready, events, exited, watcher }
    }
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
  assert.equal(log[0].reason, 'restart')
  assert.match(ready.version!, /^[0-9a-f]{8}/)
  assert.deepEqual([log.at(-1)?.pid, log.at(-1)?.code, log.at(-1)?.signal], [ready.pid, 0, null])
})

test('the watcher asked to stop passes it on and records how the proxy exited', { timeout: 6000 }, async t => {
  const { ready, exited, events, watcher } = await start(t)
  watcher.kill('SIGINT')
  await exited
  const log = events()
  assert.deepEqual(log.map(e => e.event), ['launch', 'spawned', 'ready', 'watcher_signal', 'exit'])
  assert.deepEqual([log.at(-1)?.pid, log.at(-1)?.code, log.at(-1)?.signal], [ready.pid, null, 'SIGTERM'])
})

test('the parent records SIGKILL when the proxy cannot log its own exit', { timeout: 6000 }, async t => {
  const { ready, exited, events } = await start(t)
  process.kill(ready.pid, 'SIGKILL')
  await exited
  const log = events()
  assert.deepEqual(log.map(e => e.event), ['launch', 'spawned', 'ready', 'exit'])
  assert.deepEqual([log.at(-1)?.pid, log.at(-1)?.code, log.at(-1)?.signal], [ready.pid, null, 'SIGKILL'])
})

test('a command detached survives cleanup of its launcher process group', { timeout: 6000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'shaver-detach-'))
  const pidFile = path.join(dir, 'pid')
  let pid: number | undefined
  t.after(() => {
    if (pid) process.kill(pid, 'SIGTERM')
    rmSync(dir, { force: true, recursive: true })
  })
  const script = 'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)'
  const launcher = spawn(process.execPath, [path.join(ROOT, 'src/detach.ts'), path.join(dir, 'log'), process.execPath, '-e', script, pidFile], {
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
