import { HTTP } from '../../utils/http-status.js'
import type { Response } from 'express'
import type { ConnectedAccount, File } from '@prisma/client'
import { Readable } from 'node:stream'
import type { ReadableStream } from 'node:stream/web'
import { pipeline } from 'node:stream/promises'
import { contentDisposition } from '../../utils/content-disposition.js'
import { getAuthedGoogleClient } from '../google/google.service.js'
import type { StreamFileOptions } from './stream-options.js'

type FileWithAccount = File & { connectedAccount: ConnectedAccount }
type FileDisposition = StreamFileOptions['disposition']
type FetchResponse = Awaited<ReturnType<typeof fetch>>
type ExportTarget = { mimeType: string; extension: string }
type StreamSession = { res: Response; signal: AbortSignal }
const STREAM_HIGH_WATER_MARK_BYTES = 16_384

export const googleDownloadExportMimeTypes: Record<string, ExportTarget> = {
  'application/vnd.google-apps.document': { mimeType: 'application/pdf', extension: '.pdf' },
  'application/vnd.google-apps.spreadsheet': { mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', extension: '.xlsx' },
  'application/vnd.google-apps.presentation': { mimeType: 'application/pdf', extension: '.pdf' },
  'application/vnd.google-apps.drawing': { mimeType: 'image/png', extension: '.png' },
}

const googlePreviewExportMimeTypes: Record<string, ExportTarget> = {
  ...googleDownloadExportMimeTypes,
  'application/vnd.google-apps.spreadsheet': { mimeType: 'application/pdf', extension: '.pdf' },
}

export function withExtension(fileName: string, extension: string) {
  return fileName.toLowerCase().endsWith(extension) ? fileName : `${fileName}${extension}`
}

export function normalizeHeaders(headers: Headers | Record<string, string>) {
  if (headers instanceof Headers) return Object.fromEntries(headers.entries())
  return headers
}

function abortError(signal: AbortSignal) {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error('The request was aborted.')
  error.name = 'AbortError'
  return error
}

// WHY: Credential lookups may ignore abort; a disconnected client must not wait for them.
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined)
    return Promise.reject(abortError(signal))
  }
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    const onAbort = () => { cleanup(); reject(abortError(signal)) }
    signal.addEventListener('abort', onAbort, { once: true })
    void work.then(value => { cleanup(); resolve(value) }, (error: unknown) => {
      cleanup()
      reject(error instanceof Error ? error : new Error('Google Drive request failed.', { cause: error }))
    })
  })
}

type ParsedContentRange =
  | { partial: true; start: bigint; end: bigint; total: bigint | null }
  | { partial: false; total: bigint }

function parseContentRange(value: string): ParsedContentRange | null {
  const trimmed = value.trim()
  const unsatisfied = /^bytes\s+\*\/(\d+)$/i.exec(trimmed)
  if (unsatisfied) return { partial: false, total: BigInt(unsatisfied[1]) }
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(trimmed)
  if (!match) return null
  const start = BigInt(match[1])
  const end = BigInt(match[2])
  const total = match[3] === '*' ? null : BigInt(match[3])
  if (end < start || (total !== null && end >= total)) return null
  return { partial: true, start, end, total }
}

async function cancelResponseBody(response: FetchResponse) {
  try {
    await response.body?.cancel()
  } catch {
    return
  }
}

function isClosed({ res, signal }: StreamSession) {
  return signal.aborted || res.destroyed
}

function getExportTarget(file: File, disposition: FileDisposition): ExportTarget | undefined {
  const targets = disposition === 'inline' ? googlePreviewExportMimeTypes : googleDownloadExportMimeTypes
  return Object.hasOwn(targets, file.mimeType) ? targets[file.mimeType] : undefined
}

async function fetchGoogleFile(session: StreamSession, input: { file: FileWithAccount; range?: string; exportTarget?: ExportTarget }) {
  const { file, range, exportTarget } = input
  const { signal } = session
  const auth = await abortable(getAuthedGoogleClient(file.connectedAccount), signal)
  const headers = normalizeHeaders(await abortable(auth.getRequestHeaders(), signal))
  if (isClosed(session)) return undefined

  const url = exportTarget === undefined
    ? `https://www.googleapis.com/drive/v3/files/${file.providerFileId}?alt=media`
    : `https://www.googleapis.com/drive/v3/files/${file.providerFileId}/export?mimeType=${encodeURIComponent(exportTarget.mimeType)}`
  const pendingResponse = fetch(url, {
    headers: {
      ...headers,
      'Accept-Encoding': 'identity',
      ...(range !== undefined && range !== '' && exportTarget === undefined ? { Range: range } : {}),
    },
    signal,
  })
  void pendingResponse.then(async response => {
    if (isClosed(session)) await cancelResponseBody(response)
  }, () => undefined)
  return await abortable(pendingResponse, signal)
}

async function sendProviderError(session: StreamSession, response: FetchResponse) {
  const { res, signal } = session
  // WHY: Provider diagnostics can be large or sensitive; discard them without reading.
  await abortable(cancelResponseBody(response), signal)
  if (isClosed(session)) return
  const isUnsatisfiedRange = response.status === HTTP.RANGE_NOT_SATISFIABLE
  if (isUnsatisfiedRange) {
    const contentRange = response.headers.get('content-range')
    if (contentRange !== null && parseContentRange(contentRange)?.partial === false) res.setHeader('Content-Range', contentRange)
  }
  return res.status(response.status).json({
    code: 'GOOGLE_FILE_STREAM_FAILED',
    message: isUnsatisfiedRange ? 'outside range' : 'Google Drive could not stream the file.',
  })
}

function setStreamHeaders(res: Response, input: {
  response: FetchResponse; contentRange: string | null; mimeType: string; name: string; disposition: FileDisposition
}) {
  const { response, contentRange, mimeType, name, disposition } = input
  res.status(response.status)
  res.setHeader('Content-Type', mimeType)
  res.setHeader('Accept-Ranges', 'bytes')
  if (disposition !== undefined) res.setHeader('Content-Disposition', contentDisposition(disposition, name))
  const contentLength = response.headers.get('content-length')
  if (contentLength !== null && contentLength !== '') res.setHeader('Content-Length', contentLength)
  if (contentRange !== null) res.setHeader('Content-Range', contentRange)
}

async function sendProviderStream(session: StreamSession, input: {
  response: FetchResponse; mimeType: string; name: string; disposition: FileDisposition
}) {
  const { res, signal } = session
  const { response } = input
  // WHY: Only forward a valid provider range; the provider may have ignored the requested Range.
  const contentRangeHeader = response.headers.get('content-range')
  const contentRange = contentRangeHeader !== null && parseContentRange(contentRangeHeader)?.partial === true ? contentRangeHeader : null
  if (response.status === HTTP.PARTIAL_CONTENT && contentRange === null) {
    await cancelResponseBody(response)
    if (isClosed(session)) return
    return res.status(HTTP.BAD_GATEWAY).json({ code: 'GOOGLE_FILE_STREAM_FAILED', message: 'Google Drive returned an invalid partial response.' })
  }
  if (isClosed(session)) {
    await cancelResponseBody(response)
    return
  }

  setStreamHeaders(res, { ...input, contentRange })
  if (response.body === null) {
    res.end()
    return
  }
  const body = Readable.fromWeb(response.body as ReadableStream<Uint8Array>, { highWaterMark: STREAM_HIGH_WATER_MARK_BYTES, signal })
  await pipeline(body, res, { signal })
}

function isStreamDisconnect(error: unknown) {
  return error instanceof Error
    && (error.name === 'AbortError' || (error as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE')
}

async function streamGoogleResponse(session: StreamSession, input: { file: FileWithAccount; range?: string; disposition?: FileDisposition }) {
  const { file, range, disposition } = input
  const exportTarget = getExportTarget(file, disposition)
  const response = await fetchGoogleFile(session, { file, range, exportTarget })
  if (response === undefined) return
  if (isClosed(session)) {
    await cancelResponseBody(response)
    return
  }
  if (!response.ok) return await sendProviderError(session, response)
  return await sendProviderStream(session, {
    response,
    mimeType: exportTarget?.mimeType ?? file.mimeType,
    name: exportTarget === undefined ? file.name : withExtension(file.name, exportTarget.extension),
    disposition,
  })
}

export async function streamGoogleFile(file: FileWithAccount, { range, res, disposition }: StreamFileOptions) {
  const abort = new AbortController()
  const session = { res, signal: abort.signal }
  const onClose = () => { if (!res.writableFinished) abort.abort() }
  if (isClosed(session)) return
  res.once('close', onClose)

  try {
    return await streamGoogleResponse(session, { file, range, disposition })
  } catch (error) {
    if (abort.signal.aborted) return
    if (res.destroyed && isStreamDisconnect(error)) return
    throw error
  } finally {
    res.off('close', onClose)
  }
}
