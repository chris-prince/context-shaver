// The warning for layered files (policy and model files) that couldn't be read
// and so were left out, for the startup log and `shaver info`.
import { existsSync } from 'node:fs'
import path from 'node:path'

export type Unread = { file: string; reason: string }

// `unread` and `used` are file names in `dir`, `used` top first; none if every
// file was read. The .old backups are offered only where there are some.
export function unreadWarning(dir: string, got: { used: string[]; unread: Unread[] }): string | undefined {
  if (!got.unread.length) return undefined
  const list = (xs: string[], and: string) => (xs.length < 3 ? xs.join(` ${and} `) : `${xs.slice(0, -1).join(', ')} ${and} ${xs.at(-1)}`)
  const s = (n: number) => (n > 1 ? 's' : '')
  const olds = got.unread.filter((u) => existsSync(path.join(dir, `${u.file}.old`))).length
  return (
    `Cannot read ${list(got.unread.map((u) => `${u.file} (${u.reason})`), 'or')}, so running on ${list(got.used, 'and')} alone. ` +
    `Fix the error${s(got.unread.length)}${olds ? `, or try restoring the .old backup${s(olds)}` : ''}, then restart shaver.`
  )
}
