import { GetObjectCommand, type GetObjectCommandOutput } from '@aws-sdk/client-s3'
import { Readable } from 'node:stream'
import { HTTP } from '../../utils/http-status.js'
import { GOOGLE_API, parseFileId } from '../compression/google-api.js'
import { provider, type ObjectInfo, type Source } from '../compression/provider.js'
import { normalizeHeaders } from '../files/stream-google-file.js'
import { getAuthedGoogleClient } from '../google/google.service.js'
import { abortable } from '../renditions/source-provider.js'
import { inspectS3ForRecovery } from '../recovery/provider-s3.js'
import { createS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'

type SourceOptions = { file: Source; signal: AbortSignal }
type DownloadOptions = SourceOptions & { version: ObjectInfo; expectedDigest?: string }
type Download = { body: Readable; close: () => void }

export function invalidContent(): Error {
  return new Error('The stored file could not be verified.')
}

export function hasUsableEtag(etag: string): boolean {
  const value = etag.trim()
  return value !== '' && value !== '""' && !/^W\//i.test(value)
}

function hasPendingS3Digest(file: Source): boolean {
  return file.provider === 's3' && file.pendingSha256 !== null && /^[a-f\d]{64}$/i.test(file.pendingSha256)
}

export async function inspectContent({ file, signal }: SourceOptions): Promise<ObjectInfo> {
  const store = provider(file)
  const info = hasPendingS3Digest(file) ? await inspectS3ForRecovery(file, signal)
    : await abortable(signal, { work: () => store.inspect(file, file.providerFileId) })
  if (!info || info.id !== file.providerFileId || info.size !== file.sizeBytes) throw invalidContent()
  const expected = file.provider === 'google_drive' ? file.checksum?.toLowerCase() : file.checksum
  if (expected != null && expected !== '' && expected !== info.checksum) throw invalidContent()
  return info
}

export function requireSameVersion(before: ObjectInfo, after: ObjectInfo): void {
  if (before.etag !== after.etag || before.checksum !== after.checksum || before.mimeType !== after.mimeType) {
    throw invalidContent()
  }
}

function isIdentityEncoding(encoding: string | null | undefined): boolean {
  return encoding === undefined || encoding === null || encoding.toLowerCase() === 'identity'
}

function s3Body(response: GetObjectCommandOutput, { size, expectedEtag }: {
  size: bigint; expectedEtag: string | undefined
}): Readable {
  const { Body: body, ETag: etag, ContentLength: length, ContentEncoding: encoding, ContentRange: range } = response
  const validLength = length === undefined || (Number.isSafeInteger(length) && BigInt(length) === size)
  if (!(body instanceof Readable)) throw invalidContent()
  if (response.$metadata.httpStatusCode === HTTP.OK && (expectedEtag === undefined || etag === expectedEtag) && range === undefined &&
      isIdentityEncoding(encoding) && validLength) return body
  body.destroy()
  throw invalidContent()
}

async function openS3({ file, signal, version, expectedDigest }: DownloadOptions): Promise<Download> {
  const requireEtag = hasUsableEtag(version.etag)
  if (!requireEtag && expectedDigest === undefined) throw invalidContent()
  const config = await abortable(signal, { work: () => getS3ConfigForAccount(file.connectedAccountId, file.userId) })
  signal.throwIfAborted()
  const client = createS3Client(config)
  try {
    const response = await abortable(signal, {
      work: () => client.send(new GetObjectCommand({ Bucket: config.bucket, Key: version.id, ...(requireEtag ? { IfMatch: version.etag } : {}) }),
        { abortSignal: signal }),
      onLate: ({ Body: body }) => { if (body instanceof Readable) body.destroy() },
    })
    const body = s3Body(response, { size: version.size, expectedEtag: requireEtag ? version.etag : undefined })
    return { body, close: () => { body.destroy(); client.destroy() } }
  } catch (error) {
    client.destroy()
    throw error
  }
}

function googleBody(response: Response, size: bigint): Readable {
  const length = response.headers.get('content-length')
  const validLength = length === null || (/^\d{1,30}$/.test(length) && BigInt(length) === size)
  if (response.status === HTTP.OK && response.body !== null && !response.headers.has('content-range') &&
      isIdentityEncoding(response.headers.get('content-encoding')) && validLength) return Readable.from(response.body)
  void response.body?.cancel().catch(() => undefined)
  throw invalidContent()
}

async function openGoogle({ file, signal, version }: DownloadOptions): Promise<Download> {
  if (version.etag === '') throw invalidContent()
  const auth = await abortable(signal, { work: () => getAuthedGoogleClient(file.connectedAccount) })
  const headers = normalizeHeaders(await abortable(signal, { work: () => auth.getRequestHeaders() }))
  /* WHY: Drive's metadata ETag is not the media ETag. Fence the media read with
   * metadata inspections and validate its bytes against the metadata checksum. */
  const url = `${GOOGLE_API}/drive/v3/files/${parseFileId(version.id)}?alt=media&supportsAllDrives=true`
  const response = await abortable(signal, {
    work: () => fetch(url, { headers: { ...headers, 'Accept-Encoding': 'identity' }, redirect: 'error', signal }),
    onLate: value => { void value.body?.cancel().catch(() => undefined) },
  })
  const body = googleBody(response, version.size)
  return { body, close: () => { body.destroy() } }
}

export async function openContent(options: DownloadOptions): Promise<Download> {
  if (options.file.provider === 's3') return await openS3(options)
  if (options.file.provider === 'google_drive') return await openGoogle(options)
  throw invalidContent()
}
