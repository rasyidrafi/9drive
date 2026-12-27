import { isOutputMime } from './policy.js'
import { HTTP } from '../../utils/http-status.js'
import { getAuthedGoogleClient } from '../google/google.service.js'
import { googleUploadLocation } from '../google/upload-session-url.js'
import type { ObjectInfo, Session, StorageContext } from './provider.js'

export const GOOGLE_API = 'https://www.googleapis.com'

const BYTES_PER_KIBIBYTE = 1024
const BYTES_PER_MEBIBYTE = BYTES_PER_KIBIBYTE * BYTES_PER_KIBIBYTE
const CHUNK_SIZE_MEBIBYTES = 16
const UPLOAD_ALIGNMENT_KIBIBYTES = 256
const CHUNK_SIZE_BYTES = CHUNK_SIZE_MEBIBYTES * BYTES_PER_MEBIBYTE
const UPLOAD_ALIGNMENT_BYTES = UPLOAD_ALIGNMENT_KIBIBYTES * BYTES_PER_KIBIBYTE
const MAX_FILE_ID_LENGTH = 512
const MAX_ETAG_LENGTH = 1024
const MAX_DECIMAL_DIGITS = 30
const REQUEST_TIMEOUT_MS = 120_000
const RESUME_INCOMPLETE_STATUS = 308
const ZERO_BYTES = 0n
const ONE_BYTE = 1n
const INCOMPLETE_METADATA = 'incomplete file metadata'

export function invalid(message: string): never { throw new Error(`Google compression: ${message}`) }

export function parseFileId(id: unknown): string {
  if (typeof id !== 'string' || id.length > MAX_FILE_ID_LENGTH || !/^[A-Za-z0-9_-]+$/.test(id)) invalid('invalid file ID')
  return id
}

export function parseEtag(value: unknown): string {
  /* WHY: No wildcard, weak ETags, lists or header injection. Preserve the quotes. */
  if (typeof value !== 'string' || value.length > MAX_ETAG_LENGTH || !/^"[\x21\x23-\x7e\x80-\xff]+"$/.test(value)) {
    invalid('missing or invalid ETag')
  }
  return value
}

function isUnsignedDecimal(value: string): boolean { return value.length <= MAX_DECIMAL_DIGITS && /^\d+$/.test(value) }

export function parseOffset(value: unknown): bigint {
  if (typeof value !== 'string' || !isUnsignedDecimal(value)) invalid('invalid offset')
  return BigInt(value)
}

export function requireOutputMime(mime: string): void {
  if (!isOutputMime(mime)) invalid('invalid output MIME type')
}

export function stageName(id: string): string { return `.9drive-compression-${parseFileId(id)}` }

export function parseSessionUrl(value: unknown): string {
  return googleUploadLocation(value) ?? invalid('invalid upload session')
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export async function parseJson(response: Response): Promise<Record<string, unknown>> {
  let value: unknown
  try { value = await response.json() } catch { return invalid('invalid provider response') }
  return record(value) ?? invalid('invalid provider response')
}

async function authHeaders(file: StorageContext): Promise<Headers> {
  try {
    const auth = await getAuthedGoogleClient(file.connectedAccount)
    return new Headers(await auth.getRequestHeaders())
  } catch { return invalid('authorization unavailable') }
}

type RequestOptions = { file: StorageContext; url: string; init?: RequestInit }

export async function request({ file, url, init = {} }: RequestOptions): Promise<Response> {
  const headers = await authHeaders(file)
  new Headers(init.headers).forEach((value, key) => headers.set(key, value))
  try {
    /* WHY: Fetch exceptions may contain a session URL or credentials. */
    return await fetch(url, { ...init, headers, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  } catch { return invalid('request failed') }
}

export function cancelResponseBody(response: Response): void {
  /* WHY: Cancellation is best effort; transport cleanup must not delay reconciliation. */
  void response.body?.cancel().catch(() => undefined)
}

export function statusError(response: Response): never {
  cancelResponseBody(response)
  return invalid(`request failed (${response.status})`)
}

/* DESIGN: v3 removed File.etag and cannot be relied upon to honor If-Match on writes.
 * v2 exposes the file metadata ETag. Whether v2 enforces each mutation's
 * precondition must be verified against an isolated Drive before rollout. */
type MetadataParent = { id: string; isRoot: boolean }
export type Metadata = ObjectInfo & { title: string; parents: MetadataParent[] }

function parseMetadataSize(value: unknown): bigint {
  if (typeof value !== 'string' || !isUnsignedDecimal(value)) invalid(INCOMPLETE_METADATA)
  return BigInt(value)
}

function parseMetadataMime(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) invalid(INCOMPLETE_METADATA)
  return value
}

function parseMetadataChecksum(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-fA-F0-9]{32}$/.test(value)) invalid(INCOMPLETE_METADATA)
  return value.toLowerCase()
}

function parseMetadataParent(value: unknown): MetadataParent {
  const parent = record(value)
  if (typeof parent?.id !== 'string') return invalid('invalid file parent')
  return { id: parseFileId(parent.id), isRoot: parent.isRoot === true }
}

function parseMetadataParents(value: unknown): MetadataParent[] {
  if (!Array.isArray(value)) invalid(INCOMPLETE_METADATA)
  return value.map(parseMetadataParent)
}

function metadataSummary(data: Record<string, unknown>, id: string) {
  if (data.id !== id || typeof data.title !== 'string') invalid(INCOMPLETE_METADATA)
  const size = parseMetadataSize(data.fileSize)
  const mimeType = parseMetadataMime(data.mimeType)
  const checksum = parseMetadataChecksum(data.md5Checksum)
  if (record(data.labels)?.trashed === true) invalid(INCOMPLETE_METADATA)
  return { size, mimeType, checksum, title: data.title }
}

export async function readMetadata(file: StorageContext, id: string): Promise<Metadata | null> {
  parseFileId(id)
  const url = `${GOOGLE_API}/drive/v2/files/${id}?fields=id,title,fileSize,mimeType,md5Checksum,etag,parents(id,isRoot),labels(trashed)&supportsAllDrives=true`
  const response = await request({ file, url })
  if (response.status === HTTP.NOT_FOUND) {
    cancelResponseBody(response)
    return null
  }
  if (!response.ok) statusError(response)
  const data = await parseJson(response)
  const summary = metadataSummary(data, id)
  const parents = parseMetadataParents(data.parents)
  return { id, ...summary, etag: parseEtag(data.etag), parents }
}

type StageExpectation = { id: string; size: bigint; mime: string }

function sameStage(info: Metadata | null, expected: StageExpectation): boolean {
  return info !== null && info.id === expected.id && info.size === expected.size && info.mimeType === expected.mime
    && info.title === stageName(expected.id) && info.parents.length === 1 && info.parents[0].isRoot
}

type SessionExpectation = { file: StorageContext; state: Session; total: bigint; mime: string }

async function completed(expected: SessionExpectation): Promise<Session> {
  const { file, state, total, mime } = expected
  const info = await readMetadata(file, state.id)
  if (!sameStage(info, { id: state.id, size: total, mime })) invalid('completed upload not found in staging')
  return { ...state, offset: total.toString(), parts: [] }
}

function progress(response: Response, total: bigint): bigint {
  const range = response.headers.get('range')
  if (range === null || range.length === 0) return ZERO_BYTES
  const match = /^bytes=0-(\d{1,30})$/i.exec(range)
  if (!match) return invalid('invalid upload range')
  const offset = BigInt(match[1]) + ONE_BYTE
  if (offset >= total) invalid('invalid incomplete upload range')
  return offset
}

type QueryOptions = { file: StorageContext; url: string; total: bigint }

function query(options: QueryOptions): Promise<Response> {
  const { file, url, total } = options
  return request({ file, url, init: {
    method: 'PUT', headers: { 'Content-Length': '0', 'Content-Range': `bytes */${total}` },
  } })
}

type UploadWindow = { start: bigint; end: bigint }
type ReconcileOptions = { response: Response; expected: SessionExpectation; window: UploadWindow }

async function reconcile(options: ReconcileOptions): Promise<Session | bigint> {
  const { response, expected, window } = options
  if (response.status === RESUME_INCOMPLETE_STATUS) {
    cancelResponseBody(response)
    const offset = progress(response, expected.total)
    /* WHY: We can only account for bytes included in this retry, never guessed data. */
    if (offset < window.start || offset > window.end) invalid('upload offset conflict')
    return offset
  }
  if (response.ok || response.status === HTTP.NOT_FOUND || response.status === HTTP.GONE) {
    cancelResponseBody(response)
    /* WHY: The final reply or session may have been lost. The reserved ID lets us
     * reconcile only a matching, fully uploaded object in our staging area. */
    return await completed(expected)
  }
  return statusError(response)
}

type UploadStateOptions = { file: StorageContext; state: Session; chunk: Buffer; total: bigint; start: bigint }

function validateUploadState(options: UploadStateOptions): void {
  const { file, state, chunk, total, start } = options
  if (state.id === file.providerFileId || total <= ZERO_BYTES || start > total
    || !Buffer.isBuffer(chunk) || !Array.isArray(state.parts)) invalid('invalid upload state')
}

function chunkRange(options: { start: bigint; chunk: Buffer; total: bigint }): bigint {
  const { start, chunk, total } = options
  const end = start + BigInt(chunk.length)
  if (chunk.length === 0 || chunk.length > CHUNK_SIZE_BYTES) invalid('invalid upload chunk')
  if (end > total || (end < total && chunk.length !== CHUNK_SIZE_BYTES)) invalid('invalid upload chunk')
  return end
}

function acknowledged(state: Session, offset: bigint): Session {
  return { ...state, offset: offset.toString(), parts: [] }
}

type RemainingChunkOptions = { chunk: Buffer; total: bigint; window: UploadWindow; serverOffset: bigint }

function remainingChunk(options: RemainingChunkOptions): Buffer {
  const { chunk, total, window, serverOffset } = options
  const skip = Number(serverOffset - window.start)
  let length = chunk.length - skip
  /* WHY: A lost response can leave an unaligned partial chunk. Non-final Drive
   * requests must have a 256 KiB multiple length; acknowledge the remainder and
   * let the caller supply more data on the next request. */
  if (window.end < total) length -= length % UPLOAD_ALIGNMENT_BYTES
  return chunk.subarray(skip, skip + length)
}

type SendPayloadOptions = { expected: SessionExpectation; url: string; window: UploadWindow; serverOffset: bigint; payload: Buffer }

async function sendPayload(options: SendPayloadOptions): Promise<Session> {
  const { expected, url, window, serverOffset, payload } = options
  const sendEnd = serverOffset + BigInt(payload.length)
  let response: Response
  try {
    response = await request({ file: expected.file, url, init: { method: 'PUT', headers: {
      'Content-Type': expected.mime,
      'Content-Length': String(payload.length),
      'Content-Range': `bytes ${serverOffset}-${sendEnd - ONE_BYTE}/${expected.total}`,
    }, body: payload as unknown as BodyInit } })
  } catch {
    const retry = await reconcile({ response: await query({ file: expected.file, url, total: expected.total }), expected, window })
    if (typeof retry === 'bigint' && retry > sendEnd) invalid('upload acknowledged unsent bytes')
    return typeof retry === 'bigint' ? acknowledged(expected.state, retry) : retry
  }
  if (response.status >= HTTP.INTERNAL_SERVER_ERROR) {
    cancelResponseBody(response)
    response = await query({ file: expected.file, url, total: expected.total })
  }
  const result = await reconcile({ response, expected, window })
  if (typeof result !== 'bigint') return result
  if (result > sendEnd) invalid('upload acknowledged unsent bytes')
  return acknowledged(expected.state, result)
}

type AppendOptions = { file: StorageContext; state: Session; chunk: Buffer; total: bigint; mime: string }

export async function appendChunk(options: AppendOptions): Promise<Session> {
  const { file, state, chunk, total, mime } = options
  parseFileId(state.id)
  requireOutputMime(mime)
  const url = parseSessionUrl(state.upload)
  const start = parseOffset(state.offset)
  validateUploadState({ file, state, chunk, total, start })
  const expected = { file, state, total, mime }
  if (start === total) return await completed(expected)
  const end = chunkRange({ start, chunk, total })
  const window = { start, end }
  const serverOffset = await reconcile({ response: await query({ file, url, total }), expected, window })
  if (typeof serverOffset !== 'bigint') return serverOffset
  if (serverOffset === end) return acknowledged(state, serverOffset)
  const payload = remainingChunk({ chunk, total, window, serverOffset })
  if (payload.length === 0) return acknowledged(state, serverOffset)
  return await sendPayload({ expected, url, window, serverOffset, payload })
}
