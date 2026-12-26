import { finished } from 'node:stream/promises'
import type { Readable } from 'node:stream'
import type { NextFunction, Response } from 'express'
import Busboy from 'busboy'
import { threeArgumentCallback } from '../../utils/positional-callback.js'
import { HTTP } from '../../utils/http-status.js'
import { env } from '../../config/env.js'
import type { AuthRequest } from '../../middleware/auth.middleware.js'
import { syncS3Quota } from '../s3/s3.service.js'
import { uploadOne, type UploadContext } from './upload-route-form-file.js'
import {
  MULTIPART_CONTENT_TYPE, parseBatchMeta, resolveUploadMeta,
  type FormFields, type UploadFileInfo, type UploadMeta, type UploadRequestFailure,
} from './upload-request.js'

const MAX_FILES_PER_REQUEST = 25
const MAX_UPLOAD_EXTRA_BYTES = 1

type FormUploadState = {
  req: AuthRequest
  res: Response
  next: NextFunction
  busboy: ReturnType<typeof Busboy>
  context: UploadContext
  fields: FormFields
  batchMeta: UploadMeta[] | null
  responded: boolean
  fileSeen: boolean
  pendingUploads: Promise<void>[]
  uploadTail: Promise<void>
  finalizeUploads: () => Promise<void>
}

function respondFormResult(state: FormUploadState) {
  const { res, context } = state
  if (context.completed.length === 0) {
    res.status(HTTP.BAD_REQUEST).json({
      code: context.failed[0]?.code ?? 'UPLOAD_FAILED',
      message: context.failed[0]?.message ?? 'Upload failed',
      failed: context.failed,
    })
    return
  }
  if (state.batchMeta === null && context.completed.length === 1 && context.failed.length === 0) {
    res.status(HTTP.CREATED).json({ file: context.completed[0] })
    return
  }
  res.status(HTTP.CREATED).json({ files: context.completed, failed: context.failed })
}

async function finalizeFormResponse(state: FormUploadState) {
  try {
    await state.finalizeUploads()
    if (state.responded) return
    state.responded = true
    respondFormResult(state)
  } catch (error) {
    state.next(error)
  }
}

function failFormRequest(state: FormUploadState, failure: UploadRequestFailure) {
  if (state.responded) return
  state.responded = true
  state.context.requestAbort.abort(new Error('Upload request rejected.'))
  state.req.unpipe(state.busboy)
  state.req.resume()
  state.busboy.destroy()
  void state.finalizeUploads()
  state.res.status(HTTP.BAD_REQUEST).json(failure)
}

function registerFilePart(state: FormUploadState, part: { fileStream: Readable; info: UploadFileInfo; fieldName: string }) {
  state.fileSeen = true
  const fileDone = finished(part.fileStream, { cleanup: true })
  void fileDone.catch(() => undefined)
  if (state.responded) {
    part.fileStream.resume()
    return
  }
  const meta = resolveUploadMeta({ fields: state.fields, batchMeta: state.batchMeta, fieldName: part.fieldName, info: part.info })
  const task = state.uploadTail.then(() => uploadOne(state.context, { fileStream: part.fileStream, info: part.info, fileDone, meta }))
  state.uploadTail = task
  state.pendingUploads.push(task)
}

function createFinalizer(options: {
  pendingUploads: Promise<void>[]
  s3AccountsToSync: Set<string>
}) {
  let finalized: Promise<void> | undefined
  return () => finalized ??= Promise.allSettled(options.pendingUploads).then(() => {
    for (const accountId of options.s3AccountsToSync) syncS3Quota(accountId).catch(() => undefined)
  })
}

function watchResponseClose(res: Response, listener: () => void) {
  const emitter: { once?: (event: string, callback: () => void) => unknown } = res
  emitter.once?.('close', listener)
}

function watchFormClose(state: FormUploadState) {
  const { busboy, req, res, context } = state
  req.once('close', () => {
    if (!req.complete) {
      state.responded = true
      context.requestAbort.abort(new Error('Upload request aborted.'))
      if (!busboy.destroyed) busboy.destroy(new Error('Upload request aborted.'))
    }
  })
  watchResponseClose(res, () => {
    if (!res.writableFinished) {
      state.responded = true
      context.requestAbort.abort(new Error('Upload response closed.'))
      req.unpipe(busboy)
      req.resume()
      if (!busboy.destroyed) busboy.destroy(new Error('Upload response closed.'))
    }
  })
}

function attachFormEvents(state: FormUploadState) {
  const { busboy } = state
  busboy.on('field', (name, value) => {
    try {
      if (name === 'sizeBytes') state.fields.sizeBytes = BigInt(value)
      if (name === 'fileName') state.fields.fileName = value
      if (name === 'mimeType') state.fields.mimeType = value
      if (name === 'folderId') state.fields.folderId = value
      if (name === 'filesMeta') state.batchMeta = parseBatchMeta(value)
    } catch {
      failFormRequest(state, { code: 'UPLOAD_INVALID_METADATA', message: 'Upload metadata is invalid.' })
    }
  })
  busboy.on('file', threeArgumentCallback(([fieldName, fileStream, info]: [string, Readable, UploadFileInfo]) => {
    registerFilePart(state, { fieldName, fileStream, info })
  }))
  busboy.on('error', (error: unknown) => {
    console.warn('[upload] multipart parser failed')
    void state.finalizeUploads()
    if (!state.responded) {
      state.responded = true
      state.next(error)
    }
  })
  busboy.on('finish', () => {
    if (!state.responded && !state.fileSeen) {
      failFormRequest(state, { code: 'UPLOAD_FILE_REQUIRED', message: 'file field required.' })
      return
    }
    void finalizeFormResponse(state)
  })
  watchFormClose(state)
}

export function processFormUpload(options: { req: AuthRequest; res: Response; next: NextFunction }): Promise<void> {
  const { req, res, next } = options
  const contentType = req.headers['content-type']
  if (contentType === undefined || !contentType.includes(MULTIPART_CONTENT_TYPE)) {
    res.status(HTTP.BAD_REQUEST).json({ code: 'UPLOAD_INVALID_CONTENT_TYPE', message: 'multipart/form-data required.' })
    return Promise.resolve()
  }
  const maxUploadBytes = BigInt(env.MAX_UPLOAD_BYTES)
  const busboy = Busboy({ headers: req.headers, limits: { files: MAX_FILES_PER_REQUEST, fileSize: env.MAX_UPLOAD_BYTES + MAX_UPLOAD_EXTRA_BYTES } })
  const context: UploadContext = {
    req, maxUploadBytes,
    reservedBytesByAccount: new Map<string, bigint>(),
    s3AccountsToSync: new Set<string>(),
    requestAbort: new AbortController(),
    completed: [],
    failed: [],
  }
  const state: FormUploadState = {
    req, res, next, busboy, context, fields: {}, batchMeta: null, responded: false, fileSeen: false,
    pendingUploads: [], uploadTail: Promise.resolve(), finalizeUploads: () => Promise.resolve(),
  }
  state.finalizeUploads = createFinalizer({ pendingUploads: state.pendingUploads, s3AccountsToSync: context.s3AccountsToSync })
  attachFormEvents(state)
  req.pipe(busboy)
  return Promise.resolve()
}
