// Launched detached by run-proxy. A parent can report the server's actual exit
// status even if the server cannot write a final log line (for example SIGKILL).
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { logProxyLifecycle } from './proxy-lifecycle.ts'

const [file, revision, reason, ...args] = process.argv.slice(2)
if (!file || !revision || !reason) throw new Error('watch-proxy requires a log path, revision and reason')
process.env.SHAVER_LIFECYCLE_LOG = file
process.env.SHAVER_LIFECYCLE_RUN = randomUUID()
const portAt = args.indexOf('--port')
const port = portAt < 0 ? 18787 : Number(args[portAt + 1])
const watcherPid = process.pid
logProxyLifecycle('launch', { watcher_pid: watcherPid, revision, reason, port })

// Keep nohup's behavior for both processes. When asked to terminate, give the
// proxy the signal and stay alive long enough to record its result.
process.on('SIGHUP', () => {})
const child = spawn(process.execPath, [fileURLToPath(new URL('./server.ts', import.meta.url)), ...args], { stdio: 'inherit' })
child.once('spawn', () => logProxyLifecycle('spawned', { pid: child.pid ?? null, watcher_pid: watcherPid }))
child.once('error', () => {
  logProxyLifecycle('spawn_error', { watcher_pid: watcherPid })
  process.exitCode = 1
})
child.once('exit', (code, signal) => {
  logProxyLifecycle('exit', { pid: child.pid ?? null, watcher_pid: watcherPid, code, signal })
  process.exitCode = code ?? 1
})
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    logProxyLifecycle('watcher_signal', { watcher_pid: watcherPid, signal })
    child.kill(signal)
  })
}
