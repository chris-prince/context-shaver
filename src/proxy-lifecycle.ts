import { appendFileSync } from 'node:fs'

// A line of proxy-data/proxy-lifecycle.jsonl, under the run ID bin/watch-proxy
// sets with the file (SHAVER_LIFECYCLE_RUN, SHAVER_LIFECYCLE_LOG), with request
// logging on or off. Only process metadata belongs here: never pass request
// data, argv or environment.
export function logProxyLifecycle(event: string, fields: Record<string, string | number | null> = {}): void {
  const file = process.env.SHAVER_LIFECYCLE_LOG
  const run = process.env.SHAVER_LIFECYCLE_RUN
  if (!file || !run) return
  const record = { time: new Date().toISOString(), run, event, ...fields }
  try {
    appendFileSync(file, JSON.stringify(record) + '\n', { mode: 0o600 })
  } catch {
    // A full disk or bad log path must not prevent a working proxy.
    console.error('shaver: could not write proxy lifecycle log')
  }
}
