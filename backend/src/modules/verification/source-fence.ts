import type { File, Prisma } from '@prisma/client'

export function verificationSourceFence(file: File): Prisma.FileWhereInput {
  return { id: file.id, userId: file.userId, status: 'active', deletedAt: null,
    provider: file.provider, connectedAccountId: file.connectedAccountId, providerFileId: file.providerFileId,
    checksum: file.checksum, sizeBytes: file.sizeBytes, mimeType: file.mimeType,
    contentSha256: file.contentSha256, pendingSha256: null, user: { status: 'active' },
    connectedAccount: { userId: file.userId, provider: file.provider, status: 'connected' } }
}
