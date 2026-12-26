import { HTTP } from '../../utils/http-status.js'
import { fileDto } from '../files/file-dto.js'
import { receiveS3MultipartPart } from './s3-multipart.js'
import { receiveS3Session } from './s3-session.js'
import { validateS3CompleteRange } from './upload-request.js'
import { requestDisconnectSignal, type UploadChunk } from './upload-route-chunk-body.js'

async function receiveMultipartChunk(
  { req, res, session, range }: UploadChunk,
  signal: AbortSignal,
) {
  const result = await receiveS3MultipartPart(req, {
    session,
    start: range.startByte,
    end: range.endByte,
    requestSignal: signal,
  })
  if (!result.code) return res.json(result)
  const message =
    result.code === 'UPLOAD_SESSION_BUSY'
      ? 'This upload is busy. Retry or query status.'
      : 'Retry from the supplied upload offset.'
  return res.status(HTTP.CONFLICT).json({ ...result, message })
}

export async function receiveS3Chunk(chunk: UploadChunk, accountId: string) {
  const { req, res, session, range } = chunk
  const disconnect = requestDisconnectSignal(req, res)
  try {
    if (session.s3PartSize != null) return await receiveMultipartChunk(chunk, disconnect.signal)
    const completeRangeFailure = validateS3CompleteRange(range)
    if (completeRangeFailure !== null)
      return res.status(HTTP.BAD_REQUEST).json(completeRangeFailure)
    const file = await receiveS3Session(req, {
      session,
      accountId,
      requestSignal: disconnect.signal,
    })
    return res.status(HTTP.CREATED).json({ status: 'completed', file: fileDto(file) })
  } finally {
    disconnect.cleanup()
    req.resume()
  }
}
