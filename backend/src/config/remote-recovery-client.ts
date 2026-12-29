import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { workerRecoveryPolicy } from './recovery.js'

const privateMask = 0o077

async function readToken(file: string): Promise<string> {
  if (!isAbsolute(file)) throw new Error('Invalid remote recovery token file')
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await handle.stat()
      if (!info.isFile() || (info.mode & privateMask) !== 0 || info.uid !== process.getuid?.()) throw new Error('Invalid token file')
      return (await handle.readFile('utf8')).trim()
    } finally { await handle.close() }
  } catch { throw new Error('Invalid remote recovery token file') }
}

function required(value: string | undefined): string {
  if (value === undefined || value === '') throw new Error('Missing remote recovery configuration')
  return value
}

export async function remoteRecoveryClientConfig() {
  const url = process.env.MEDIA_RECOVERY_REMOTE_URL?.trim()
  const root = process.env.MEDIA_RECOVERY_DIRECTORY?.trim()
  const file = process.env.MEDIA_RECOVERY_REMOTE_TOKEN_FILE?.trim()
  let token = process.env.MEDIA_RECOVERY_REMOTE_TOKEN?.trim()
  if (file !== undefined && file !== '') {
    token = await readToken(file)
  }
  return { url: required(url), root: required(root), token: required(token), policy: workerRecoveryPolicy(process.env) }
}
