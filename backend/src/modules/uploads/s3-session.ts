import { PutObjectCommand } from '@aws-sdk/client-s3'
import type { UploadSession } from '@prisma/client'
import type { Request } from 'express'
import { prisma } from '../../config/prisma.js'
import { uploadPublication } from './publication.js'
import { HttpError } from '../../utils/http-error.js'
import { buildS3ObjectKey, createS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { recordS3Usage, reserveS3Space } from './s3-multipart.js'
import { uploadCaptureFields, uploadMimeType } from './upload-media.js'
import { enqueueInTransaction } from '../media/queue.js'
import { enqueueAutomaticInTransaction } from '../compression/queue.js'

// A browser S3 session is a single fixed-length PUT. Google-style partial
// requests cannot be stitched together by PutObject. Replaying a failed PUT
// uses the same object key and publishes the file only once.
export async function receiveS3Session(req: Request, session: UploadSession, accountId: string) {
  const { userId, sizeBytes, folderId, fileName, id } = session
  if (req.headers['content-length'] !== String(sizeBytes)) {
    throw new HttpError(400, 'UPLOAD_SIZE_MISMATCH', 'Send the complete file with its original length.')
  }
  const config = await getS3ConfigForAccount(accountId, userId)
  const key = buildS3ObjectKey(config, userId, id, fileName)
  if (folderId) await prisma.folder.findFirstOrThrow({ where: { id: folderId, userId, deletedAt: null } })
  if (session.status !== 's3_ready') throw new HttpError(409, 'UPLOAD_SESSION_BUSY', 'This upload is already in progress or closed.')
  const claim = await reserveS3Space(accountId, config.quotaBytes, sizeBytes, tx => tx.uploadSession.updateMany({
    where: { id, userId, targetConnectedAccountId: accountId, status: 's3_ready' },
    data: { status: 's3_sending', s3UpdatedAt: new Date() },
  }))
  if (!claim.count) throw new HttpError(409, 'UPLOAD_SESSION_BUSY', 'This upload is already in progress or closed.')
  try {
    // Buffer only small photos eligible for date extraction. All larger
    // uploads go straight to S3 with backpressure and a known Content-Length.
    let mimeType = session.mimeType
    let body: Request | Buffer = req
    if (sizeBytes <= 16n * 1024n * 1024n && (mimeType.startsWith('image/') || mimeType === 'application/octet-stream')) {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      body = Buffer.concat(chunks)
      if (BigInt(body.length) !== sizeBytes) throw new HttpError(400, 'UPLOAD_SIZE_MISMATCH', 'Incomplete file.')
      mimeType = uploadMimeType(mimeType, body)
    }
    const capture = Buffer.isBuffer(body) ? await uploadCaptureFields(mimeType, body) : {}
    const client = createS3Client(config)
    try {
      await client.send(new PutObjectCommand({
        Bucket: config.bucket, Key: key, Body: body, ContentType: mimeType, ContentLength: Number(sizeBytes),
      }))
    } finally {
      client.destroy()
    }
    return await prisma.$transaction(async tx => {
      await recordS3Usage(tx, accountId, config.quotaBytes, sizeBytes)
      const file = await tx.file.create({ data: {
        ...capture, ...await uploadPublication(tx), id, userId, folderId, connectedAccountId: accountId, provider: 's3', providerFileId: key,
        name: fileName, mimeType, sizeBytes,
      } })
      await enqueueInTransaction(tx, file, 50)
      await enqueueAutomaticInTransaction(tx, file)
      await tx.uploadSession.update({ where: { id }, data: { status: 'completed', completedAt: new Date() } })
      return file
    })
  } catch (error) {
    await prisma.uploadSession.updateMany({ where: { id, status: 's3_sending' }, data: { status: 's3_ready' } })
    throw error
  }
}
