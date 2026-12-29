import { createHash } from 'node:crypto'
import type { File } from '@prisma/client'

function scope(value: string): string {
  if (value.length === 0) throw new Error('Invalid recovery object scope')
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export function recoveryObjectKey(file: Pick<File, 'userId' | 'id'>, artifactKey: string): string {
  if (!/^[a-f0-9]{64}$/.test(artifactKey)) throw new Error('Invalid recovery artifact key')
  return `.9drive-private/recovery-v1/${scope(file.userId)}/${scope(file.id)}/${artifactKey}`
}
