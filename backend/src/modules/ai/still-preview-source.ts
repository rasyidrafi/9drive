import type { ConnectedAccount, File } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { resultSourceVersion } from './result-source.js'

export type FileWithAccount = File & { connectedAccount: ConnectedAccount }
export { MAX_STILL_BYTES, tooLarge, unavailable, unsupported } from './preview-policy.js'

function active(file: FileWithAccount): boolean {
  const account = file.connectedAccount
  return file.status === 'active' && file.deletedAt === null &&
    account.id === file.connectedAccountId && account.userId === file.userId && account.status === 'connected'
}

export async function previewSourceUnchanged(file: FileWithAccount): Promise<boolean> {
  if (!active(file)) return false
  const current = await prisma.file.findFirst({
    where: { id: file.id, userId: file.userId, status: 'active', deletedAt: null },
    include: { connectedAccount: true },
  })
  return current != null &&
    active({ ...current, connectedAccount: current.connectedAccount }) &&
    resultSourceVersion(file) === resultSourceVersion(current)
}
