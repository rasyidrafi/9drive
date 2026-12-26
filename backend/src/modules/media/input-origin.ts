import { GetObjectCommand } from '@aws-sdk/client-s3'
import type { ConnectedAccount, File } from '@prisma/client'
import { Readable } from 'node:stream'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { normalizeHeaders } from '../files/stream-google-file.js'
import { getAuthedGoogleClient } from '../google/google.service.js'
import { createS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'

export type Selection = { start: bigint; end: bigint; length: bigint; partial: boolean }
export type Origin = {
  body: Readable
  status: number
  length: string | undefined
  range: string | undefined
  encoding: string | undefined
  close: () => void
}
export type Source = { file: File; account: ConnectedAccount }
type OriginRequest = { selection: Selection; signal: AbortSignal }

export function unavailable() {
  return new HttpError(
    HTTP.BAD_GATEWAY,
    'MEDIA_SOURCE_UNAVAILABLE',
    'Could not retrieve the media source.',
  )
}

// WHY: Credential/config lookups may ignore cancellation, but must not hold the request open.
export function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined)
    return Promise.reject(unavailable())
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      reject(unavailable())
    }
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    void work
      .then((value) => {
        cleanup()
        resolve(value)
      })
      .catch((error: unknown) => {
        cleanup()
        reject(
          error instanceof Error
            ? error
            : new Error('Media input retrieval failed.', { cause: error }),
        )
      })
  })
}

function rangeHeader(selection: Selection) {
  return selection.partial ? `bytes=${selection.start}-${selection.end}` : undefined
}

async function openS3Origin(file: File, { selection, signal }: OriginRequest): Promise<Origin> {
  const config = await abortable(
    getS3ConfigForAccount(file.connectedAccountId, file.userId),
    signal,
  )
  const client = createS3Client(config)
  try {
    const pending = client.send(
      new GetObjectCommand({
        Bucket: config.bucket,
        Key: file.providerFileId,
        Range: rangeHeader(selection),
      }),
      { abortSignal: signal },
    )
    void pending
      .then((response) => {
        if (signal.aborted) (response.Body as Readable | undefined)?.destroy()
      })
      .catch(() => undefined)
    const response = await abortable(pending, signal)
    const body = response.Body as Readable | undefined
    if (body === undefined && selection.length !== BigInt(0)) throw unavailable()
    return {
      body: body ?? Readable.from([]),
      status: response.$metadata.httpStatusCode ?? 0,
      length: response.ContentLength === undefined ? undefined : String(response.ContentLength),
      range: response.ContentRange,
      encoding: response.ContentEncoding,
      close: () => {
        body?.destroy()
        client.destroy()
      },
    }
  } catch {
    client.destroy()
    throw unavailable()
  }
}

async function openGoogleOrigin(
  { file, account }: Source,
  { selection, signal }: OriginRequest,
): Promise<Origin> {
  const range = rangeHeader(selection)
  try {
    const auth = await abortable(getAuthedGoogleClient(account), signal)
    const headers = normalizeHeaders(await abortable(auth.getRequestHeaders(), signal))
    const pending = fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.providerFileId)}?alt=media`,
      {
        headers: {
          ...headers,
          'Accept-Encoding': 'identity',
          ...(range !== undefined ? { Range: range } : {}),
        },
        signal,
      },
    )
    void pending
      .then((response) => {
        if (signal.aborted) return response.body?.cancel()
      })
      .catch(() => undefined)
    const response = await abortable(pending, signal)
    if (response.body === null && selection.length !== BigInt(0)) throw unavailable()
    const body = response.body === null ? Readable.from([]) : Readable.from(response.body)
    return {
      body,
      status: response.status,
      length: response.headers.get('content-length') ?? undefined,
      range: response.headers.get('content-range') ?? undefined,
      encoding: response.headers.get('content-encoding') ?? undefined,
      close: () => {
        body.destroy()
      },
    }
  } catch {
    throw unavailable()
  }
}

export async function openOrigin(source: Source, request: OriginRequest): Promise<Origin> {
  if (source.file.provider === 's3') return await openS3Origin(source.file, request)
  if (source.file.provider === 'google_drive') return await openGoogleOrigin(source, request)
  throw unavailable()
}

function matchesOriginRange(
  origin: Origin,
  { selection, total }: { selection: Selection; total: bigint },
) {
  if (!selection.partial)
    return origin.status === HTTP.OK && (origin.range === undefined || origin.range === '')
  if (origin.status !== HTTP.OK && origin.status !== HTTP.PARTIAL_CONTENT) return false
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(origin.range ?? '')
  return (
    match !== null &&
    BigInt(match[1]) === selection.start &&
    BigInt(match[2]) === selection.end &&
    BigInt(match[3]) === total
  )
}

// WHY: Never relabel a provider's ignored or wrong Range as the requested bytes.
export function validateOrigin(origin: Origin, expected: { selection: Selection; total: bigint }) {
  if (
    origin.encoding !== undefined &&
    origin.encoding !== '' &&
    origin.encoding.toLowerCase() !== 'identity'
  )
    throw unavailable()
  if (!matchesOriginRange(origin, expected)) throw unavailable()
  if (
    origin.length !== undefined &&
    (!/^\d+$/.test(origin.length) || BigInt(origin.length) !== expected.selection.length)
  )
    throw unavailable()
}
