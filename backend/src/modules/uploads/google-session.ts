import type { UploadSession } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'

const googleFile = z.object({ id: z.string().min(1), name: z.string().optional(), mimeType: z.string().optional() })

// A status check after a lost response can be the first time we learn that
// Google committed the upload. Publish the file and session together, whether
// completion was reported by the final chunk or by the status endpoint.
export async function commitGoogleSession(session: UploadSession, accountId: string, response: Response) {
  const parsed = googleFile.safeParse(await response.json().catch(() => null))
  if (!parsed.success) throw new HttpError(502, 'UPLOAD_METADATA_MISSING', 'Could not confirm the uploaded file.')
  const metadata = parsed.data
  const source = { userId: session.userId, provider: 'google_drive', connectedAccountId: accountId, providerFileId: metadata.id }
  return prisma.$transaction(async tx => {
    const claim = await tx.uploadSession.updateMany({
      where: { id: session.id, userId: session.userId, targetConnectedAccountId: accountId, status: { not: 'completed' } },
      data: { status: 'completed', errorMessage: null, completedAt: new Date() },
    })
    const existing = await tx.file.findFirst({ where: source })
    if (existing) return { file: existing, first: Boolean(claim.count) }
    if (!claim.count) throw new HttpError(409, 'UPLOAD_SESSION_CLOSED', 'Upload session is closed.')
    const file = await tx.file.create({ data: {
      ...source, folderId: session.folderId, name: metadata.name || session.fileName,
      mimeType: metadata.mimeType || session.mimeType, sizeBytes: session.sizeBytes,
    } })
    return { file, first: true }
  })
}
