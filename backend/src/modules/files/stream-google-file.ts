import type { Response } from 'express'
import type { ConnectedAccount, File } from '@prisma/client'
import { Readable } from 'node:stream'
import type { ReadableStream } from 'node:stream/web'
import { pipeline } from 'node:stream/promises'
import { contentDisposition } from '../../utils/content-disposition.js'
import { getAuthedGoogleClient } from '../google/google.service.js'

type FileWithAccount = File & { connectedAccount: ConnectedAccount }
type StreamOptions = { disposition?: 'inline' | 'attachment' }
type FetchResponse = Awaited<ReturnType<typeof fetch>>

export const googleDownloadExportMimeTypes: Record<string, { mimeType: string; extension: string }> = {
  'application/vnd.google-apps.document': { mimeType: 'application/pdf', extension: '.pdf' },
  'application/vnd.google-apps.spreadsheet': { mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', extension: '.xlsx' },
  'application/vnd.google-apps.presentation': { mimeType: 'application/pdf', extension: '.pdf' },
  'application/vnd.google-apps.drawing': { mimeType: 'image/png', extension: '.png' },
}

const googlePreviewExportMimeTypes: Record<string, { mimeType: string; extension: string }> = {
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
  const reason = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error('The request was aborted.')
  error.name = 'AbortError'
  return error
}

// Credential lookups and fetch are not all abort-aware. Never hold a request
// open after its socket has gone away.
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => {})
    return Promise.reject(abortError(signal))
  }
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    const onAbort = () => { cleanup(); reject(abortError(signal)) }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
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
    // The body may already be closed, locked or aborted.
  }
}

export async function streamGoogleFile(file: FileWithAccount, range: string | undefined, res: Response, options: StreamOptions = {}) {
  const abort = new AbortController()
  const onClose = () => { if (!res.writableFinished) abort.abort() }
  if (res.destroyed) {
    abort.abort()
    return
  }
  res.once('close', onClose)

  try {
    const auth = await abortable(getAuthedGoogleClient(file.connectedAccount), abort.signal)
    const headers = normalizeHeaders(await abortable(auth.getRequestHeaders(), abort.signal))
    if (abort.signal.aborted || res.destroyed) return

    const exportTarget = (options.disposition === 'inline' ? googlePreviewExportMimeTypes : googleDownloadExportMimeTypes)[file.mimeType]
    const responseMimeType = exportTarget?.mimeType ?? file.mimeType
    const responseFileName = exportTarget ? withExtension(file.name, exportTarget.extension) : file.name
    const url = exportTarget
      ? `https://www.googleapis.com/drive/v3/files/${file.providerFileId}/export?mimeType=${encodeURIComponent(exportTarget.mimeType)}`
      : `https://www.googleapis.com/drive/v3/files/${file.providerFileId}?alt=media`

    const pendingResponse = fetch(url, {
      headers: {
        ...headers,
        'Accept-Encoding': 'identity',
        ...(range && !exportTarget ? { Range: range } : {}),
      },
      signal: abort.signal,
    })
    void pendingResponse.then(async response => {
      if (abort.signal.aborted || res.destroyed) await cancelResponseBody(response)
    }, () => {})

    const response = await abortable(pendingResponse, abort.signal)
    if (abort.signal.aborted || res.destroyed) {
      await cancelResponseBody(response)
      return
    }

    if (!response.ok) {
      let message: string
      try {
        message = await abortable(response.text(), abort.signal)
      } catch {
        if (abort.signal.aborted || res.destroyed) return
        message = response.statusText
      }
      if (abort.signal.aborted || res.destroyed) return
      if (response.status === 416) {
        const contentRange = response.headers.get('content-range')
        if (contentRange && parseContentRange(contentRange)?.partial === false) res.setHeader('Content-Range', contentRange)
      }
      return res.status(response.status).json({ code: 'GOOGLE_FILE_STREAM_FAILED', message: message || response.statusText })
    }

    const contentRangeHeader = response.headers.get('content-range')
    const parsedContentRange = contentRangeHeader ? parseContentRange(contentRangeHeader) : null
    if (response.status === 206 && (!parsedContentRange || !parsedContentRange.partial)) {
      await cancelResponseBody(response)
      if (abort.signal.aborted || res.destroyed) return
      return res.status(502).json({ code: 'GOOGLE_FILE_STREAM_FAILED', message: 'Google Drive returned an invalid partial response.' })
    }

    if (abort.signal.aborted || res.destroyed) {
      await cancelResponseBody(response)
      return
    }

    res.status(response.status)
    res.setHeader('Content-Type', responseMimeType)
    res.setHeader('Accept-Ranges', 'bytes')
    if (options.disposition) res.setHeader('Content-Disposition', contentDisposition(options.disposition, responseFileName))

    const contentLength = response.headers.get('content-length')
    if (contentLength) res.setHeader('Content-Length', contentLength)
    // Only forward a syntactically valid byte range. Never invent one from the
    // requested Range when the provider returned a full response.
    if (contentRangeHeader && parsedContentRange?.partial) res.setHeader('Content-Range', contentRangeHeader)

    if (!response.body) {
      res.end()
      return
    }
    const body = Readable.fromWeb(response.body as ReadableStream<Uint8Array>, { highWaterMark: 16 * 1024, signal: abort.signal })
    await pipeline(body, res, { signal: abort.signal })
  } catch (error) {
    if (abort.signal.aborted) return
    if (res.destroyed && error instanceof Error
      && (error.name === 'AbortError' || (error as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE')) return
    throw error
  } finally {
    res.off('close', onClose)
  }
}
