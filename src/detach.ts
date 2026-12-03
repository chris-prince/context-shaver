// Starts a command in a session of its own, its output appended to a log, and
// returns: bin/run-proxy starts the proxy's watcher (bin/watch-proxy) so. nohup
// would leave it in the caller's process group, and a launcher that cleans up
// its group on exit would take the proxy with it.
//
// usage: node detach.ts <log> <command> [args]
import { spawn } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'

const [log, command, ...args] = process.argv.slice(2)
if (!log || !command) throw new Error('usage: detach.ts <log> <command> [args]')
const fd = openSync(log, 'a', 0o600)
try {
  const child = spawn(command, args, { detached: true, stdio: ['ignore', fd, fd] })
  child.once('spawn', () => child.unref())
  child.once('error', (err) => {
    console.error(`detach: could not start ${command}: ${err.message}`)
    process.exitCode = 1
  })
} finally {
  closeSync(fd)
}
