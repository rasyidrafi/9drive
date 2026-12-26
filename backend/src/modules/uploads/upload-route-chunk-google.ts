import type { ConnectedAccount, UploadSession } from '@prisma/client'
import { finished } from 'node:stream/promises'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { fileDto } from '../files/file-dto.js'
import {
  discardUploadResponse,
  finishGoogleUpload,
  googleAuthorization,
  googleDeadline,
  googleLease,
  releaseGoogleSession,
  requireGoogleSessionUrl,
} from './google-session.js'
import {
  ONE_BYTE,
  parseAcknowledgedOffset,
  REQUEST_TIMEOUT_STATUS,
  RESUME_INCOMPLETE_STATUS,
} from './upload-request.js'
import { requestDisconnectSignal, type UploadChunk } from './upload-route-chunk-body.js'

type GoogleChunk = UploadChunk & {
  session: UploadSession & { s3UpdatedAt: Date }
  account: ConnectedAccount
}
type ChunkLease = { release: boolean }

async function putGoogleChunk(
  { req, range, session, account }: GoogleChunk,
  options: { disconnect: AbortSignal; lease: ChunkLease },
) {
  const uri = requireGoogleSessionUrl(session.googleSessionUri)
  const authorization = await googleAuthorization(account)
  const interrupt = new AbortController()
  const signal = AbortSignal.any([googleDeadline(session), options.disconnect, interrupt.signal])
  if (signal.aborted)
    throw new HttpError(
      HTTP.CONFLICT,
      'UPLOAD_SESSION_BUSY',
      'This upload is busy. Retry or query status.',
    )
  // WHY: After dispatch Google may still commit. Fence an interrupted write until status can reconcile it.
  options.lease.release = false
  const bodyDone = finished(req, { cleanup: true, signal })
  const request: RequestInit & { duplex: 'half' } = {
    method: 'PUT',
    redirect: 'manual',
    headers: {
      Authorization: authorization,
      'Content-Range': range.header,
      'Content-Length': (range.endByte - range.startByte + ONE_BYTE).toString(),
    },
    // WHY: Node's fetch supports async iterable bodies, unlike the DOM BodyInit type.
    body: req as AsyncIterable<Uint8Array> as BodyInit,
    duplex: 'half',
    signal,
  }
  const [response] = await Promise.all([fetch(uri, request), bodyDone]).catch((error) => {
    interrupt.abort()
    throw error
  })
  return response
}

function isUncertainWriteStatus(status: number): boolean {
  // WHY: Timeouts, throttling and server failures can follow an accepted write.
  return (
    status >= HTTP.INTERNAL_SERVER_ERROR ||
    status === REQUEST_TIMEOUT_STATUS ||
    status === HTTP.TOO_MANY_REQUESTS
  )
}

async function respondToGoogleWrite(
  { res, session, account }: GoogleChunk,
  { response, lease }: { response: globalThis.Response; lease: ChunkLease },
) {
  if (!response.ok) discardUploadResponse(response)
  if (response.status === RESUME_INCOMPLETE_STATUS) {
    lease.release = true
    return res.json({
      status: 'uploading',
      offset: parseAcknowledgedOffset(response.headers.get('range')),
    })
  }
  if (response.ok) {
    try {
      const file = await finishGoogleUpload(session, { accountId: account.id, response })
      return res.status(HTTP.CREATED).json({ status: 'completed', file: fileDto(file) })
    } catch (error) {
      // WHY: A settled provider write can be reconciled even if publication or metadata parsing failed.
      lease.release = true
      throw error
    }
  }
  lease.release = !isUncertainWriteStatus(response.status)
  return res
    .status(response.status)
    .json({ code: 'UPLOAD_FAILED', message: 'Storage provider rejected the upload chunk.' })
}

async function writeLockedGoogleChunk(chunk: GoogleChunk) {
  const { req, res, session } = chunk
  const disconnect = requestDisconnectSignal(req, res)
  const lease = { release: true }
  try {
    const response = await putGoogleChunk(chunk, { disconnect: disconnect.signal, lease })
    return await respondToGoogleWrite(chunk, { response, lease })
  } finally {
    disconnect.cleanup()
    req.resume()
    if (lease.release) await releaseGoogleSession(session).catch(() => undefined)
  }
}

export async function receiveGoogleChunk(chunk: UploadChunk, account: ConnectedAccount) {
  const { req, res, session, range } = chunk
  if (session.googleSessionUri == null || session.googleSessionUri === '')
    return res
      .status(HTTP.BAD_REQUEST)
      .json({ code: 'INVALID_UPLOAD_SESSION', message: 'Upload session unavailable.' })
  const locked = await googleLease(session)
  if (locked === 'completed') {
    req.resume()
    return res.json({ status: 'completed', offset: String(range.totalBytes) })
  }
  if (locked === 'canceled') {
    req.resume()
    throw new HttpError(HTTP.CONFLICT, 'UPLOAD_SESSION_CLOSED', 'Upload session is closed.')
  }
  return await writeLockedGoogleChunk({ ...chunk, session: locked, account })
}
