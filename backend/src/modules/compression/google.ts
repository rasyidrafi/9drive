import { Readable } from 'node:stream'
import { mediaConfig } from '../../config/media.js'
import { HTTP } from '../../utils/http-status.js'
import { ensureGoogleAppFolder } from '../google/google.service.js'
import type { ObjectInfo, ObjectRange, ObjectVersion, PromoteObject, Session, StartUpload, StorageContext, UploadPart } from './provider.js'
import {
  GOOGLE_API,
  appendChunk,
  cancelResponseBody,
  invalid,
  parseEtag,
  parseFileId,
  parseJson,
  parseOffset,
  parseSessionUrl,
  readMetadata,
  request,
  requireOutputMime,
  stageName,
  statusError,
  type Metadata,
} from './google-api.js'

const ZERO_BYTES = 0n
const ONE_BYTE = 1n
const MAX_FILE_NAME_CODE_POINTS = 255

export async function planId(file: StorageContext, mime: string): Promise<string> {
  requireOutputMime(mime)
  const response = await request({ file, url: `${GOOGLE_API}/drive/v3/files/generateIds?count=1&space=drive&type=files` })
  if (!response.ok) statusError(response)
  const data = await parseJson(response)
  const ids: unknown = data.ids
  if (!Array.isArray(ids) || ids.length !== 1) invalid('failed to reserve a file ID')
  const id = parseFileId(ids[0])
  if (id === file.providerFileId) invalid('reserved source file ID')
  return id
}

export async function begin(file: StorageContext, { id, size, mime }: StartUpload): Promise<Session> {
  parseFileId(id)
  requireOutputMime(mime)
  if (id === file.providerFileId || size <= ZERO_BYTES) invalid('invalid upload')
  /* WHY: Uploads start in My Drive's root, never in 9drive or a tracked user folder.
   * Sync only walks the latter, and appDataFolder cannot be moved into My Drive. */
  const response = await request({
    file,
    url: `${GOOGLE_API}/upload/drive/v3/files?uploadType=resumable&fields=id`,
    init: {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Upload-Content-Type': mime,
        'X-Upload-Content-Length': size.toString(),
      },
      body: JSON.stringify({ id, name: stageName(id), mimeType: mime, parents: ['root'] }),
    },
  })
  if (!response.ok) statusError(response)
  cancelResponseBody(response)
  const location = response.headers.get('location')
  if (location === null) invalid('missing upload session')
  return { id, upload: parseSessionUrl(location), offset: '0', parts: [] }
}

export async function append(file: StorageContext, { state, chunk, total, mime }: UploadPart): Promise<Session> {
  return await appendChunk({ file, state, chunk, total, mime })
}

export function abort(_file: StorageContext, state: Session): Promise<void> {
  /* WHY: Drive documents no session-cancel endpoint. Abandon the incomplete URI;
   * it expires after one week. Never delete a potentially completed object here.
   * The caller must discard the URI and reconcile or reap a late completion. */
  return new Promise<void>((resolve) => {
    parseFileId(state.id)
    parseSessionUrl(state.upload)
    parseOffset(state.offset)
    resolve()
  })
}

export async function inspect(file: StorageContext, id: string): Promise<ObjectInfo | null> {
  const info = await readMetadata(file, id)
  return info === null ? null : {
    id: info.id,
    size: info.size,
    mimeType: info.mimeType,
    checksum: info.checksum,
    etag: info.etag,
  }
}

type ByteRange = { start: bigint; end: bigint; size: bigint }
type DownloadSource = NonNullable<Response['body']>
type RangeStreamOptions = { file: StorageContext; id: string; source: DownloadSource; length: bigint; etag: string }
type RangeState = { received: bigint; lastByte: Buffer | undefined }

function hasExactRange(response: Response, range: ByteRange): boolean {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('content-range') ?? '')
  if (response.status !== HTTP.PARTIAL_CONTENT || match === null) return false
  return BigInt(match[1]) === range.start && BigInt(match[2]) === range.end && BigInt(match[3]) === range.size
}

function hasFullObject(response: Response, range: ByteRange): boolean {
  return response.status === HTTP.OK && range.start === ZERO_BYTES && range.end + ONE_BYTE === range.size
    && !response.headers.has('content-range')
}

function hasDeclaredLength(response: Response, expectedLength: bigint): boolean {
  const declared = response.headers.get('content-length')
  if (declared === null) return true
  return /^\d+$/.test(declared) && BigInt(declared) === expectedLength
}

function hasIdentityEncoding(response: Response): boolean {
  const encoding = response.headers.get('content-encoding')
  return encoding === null || encoding.toLowerCase() === 'identity'
}

function downloadBody(response: Response, range: ByteRange): DownloadSource {
  const expectedLength = range.end - range.start + ONE_BYTE
  /* WHY: A server may ignore Range and return 200 only when that is exactly the
   * whole requested object. Never accept a 200 for a genuinely partial read. */
  if ((hasExactRange(response, range) || hasFullObject(response, range)) && response.body !== null
    && hasDeclaredLength(response, expectedLength) && hasIdentityEncoding(response)) return response.body
  cancelResponseBody(response)
  return invalid('invalid download range')
}

function toBuffer(value: unknown): Buffer {
  return Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array)
}

function consumeRangeBuffer(buffer: Buffer, state: RangeState): Buffer[] {
  state.received += BigInt(buffer.length)
  if (buffer.length === 0) return []
  const output: Buffer[] = []
  if (state.lastByte !== undefined) output.push(state.lastByte)
  if (buffer.length > 1) output.push(buffer.subarray(0, -1))
  /* WHY: Keep the final byte back until the version check succeeds. A client
   * receiving Content-Length bytes can otherwise regard a response as complete
   * before a late stream error is delivered. */
  state.lastByte = Buffer.from(buffer.subarray(-1))
  return output
}

function rethrowRangeError(error: unknown): never {
  if (error instanceof Error && error.message.startsWith('Google compression:')) throw error
  return invalid('download failed')
}

async function* deliverRange(options: RangeStreamOptions): AsyncGenerator<Buffer> {
  const { file, id, source, length, etag } = options
  const body = Readable.from(source)
  const state: RangeState = { received: ZERO_BYTES, lastByte: undefined }
  try {
    for await (const value of body) {
      const buffer = toBuffer(value)
      if (state.received + BigInt(buffer.length) > length) invalid('download exceeded range')
      for (const part of consumeRangeBuffer(buffer, state)) yield part
    }
    if (state.received !== length) invalid('incomplete download')
    const after = await readMetadata(file, id)
    if (after === null || after.etag !== etag) invalid('file changed during download')
    if (state.lastByte !== undefined) yield state.lastByte
  } catch (error) {
    rethrowRangeError(error)
  } finally {
    body.destroy()
  }
}

export async function read(file: StorageContext, { id, start, end, etag }: ObjectRange): Promise<Readable> {
  parseFileId(id)
  parseEtag(etag)
  /* WHY: The metadata ETag is not the media representation's ETag. Check it before
   * and after streaming instead of comparing unlike ETags. Consumers must discard
   * all bytes on stream error; the second check happens before EOF. */
  const before = await readMetadata(file, id)
  if (before === null || before.etag !== etag || start < ZERO_BYTES || end < start || end >= before.size) {
    invalid('file changed or invalid range')
  }
  const response = await request({
    file,
    url: `${GOOGLE_API}/drive/v3/files/${id}?alt=media&supportsAllDrives=true`,
    init: { headers: { Range: `bytes=${start}-${end}`, 'Accept-Encoding': 'identity' } },
  })
  const source = downloadBody(response, { start, end, size: before.size })
  return Readable.from(deliverRange({ file, id, source, length: end - start + ONE_BYTE, etag }))
}

export async function remove(file: StorageContext, { id, etag }: ObjectVersion): Promise<void> {
  parseFileId(id)
  parseEtag(etag)
  /* DESIGN: Opt in only after an isolated real-Drive test establishes that v2 DELETE
   * rejects stale If-Match. This must gate cleanup as well as publication.
   * Never emulate a conditional delete with a racy get-then-delete; v2 uses the
   * metadata ETag as its If-Match validator, unlike Drive v3. */
  if (!mediaConfig.driveConditionalWrites) invalid('conditional writes not verified')
  const response = await request({
    file,
    url: `${GOOGLE_API}/drive/v2/files/${id}?supportsAllDrives=true`,
    init: { method: 'DELETE', headers: { 'If-Match': etag } },
  })
  if (!response.ok && response.status !== HTTP.NOT_FOUND) statusError(response)
  cancelResponseBody(response)
}

function hasText(value: string | null | undefined): value is string {
  return value !== null && value !== undefined && value.length > 0
}

function requirePromotionName(name: string): string {
  if (typeof name !== 'string' || name.length === 0 || Array.from(name).length > MAX_FILE_NAME_CODE_POINTS
    || /[\x00-\x1f\x7f]/.test(name)) invalid('invalid promotion')
  return name
}

async function promotionFolder(file: StorageContext): Promise<string> {
  try {
    return parseFileId(file.targetFolder ?? await ensureGoogleAppFolder(file.connectedAccount))
  } catch {
    return invalid('app folder unavailable')
  }
}

type PromotionTarget = { name: string; folder: string; etag: string; checksum: string | null | undefined }

function isPromoted(info: Metadata, target: PromotionTarget): boolean {
  const sameChecksum = hasText(target.checksum) && target.checksum === info.checksum
  return info.title === target.name && info.parents.length === 1 && info.parents[0].id === target.folder
    && (info.etag === target.etag || sameChecksum)
}

function isStaged(info: Metadata, id: string): boolean {
  return info.title === stageName(id) && info.parents.length === 1 && info.parents[0].isRoot
}

export async function promote(file: StorageContext, { id, name, etag }: PromoteObject): Promise<void> {
  parseFileId(id)
  parseEtag(etag)
  if (!mediaConfig.driveConditionalWrites) invalid('conditional writes not verified')
  /* DESIGN: The publication transaction already points file.providerFileId at this
   * output. Its staging name, parent and ETag are the mutation preconditions. */
  const requestedName = requirePromotionName(name)
  const info = await readMetadata(file, id)
  if (info === null) invalid('file changed before promotion')
  const folder = await promotionFolder(file)
  if (isPromoted(info, { name: requestedName, folder, etag, checksum: file.checksum })) return
  if (info.etag !== etag) invalid('file changed before promotion')
  if (!isStaged(info, id)) invalid('file is not in staging')
  const params = new URLSearchParams({
    addParents: folder,
    removeParents: info.parents[0].id,
    supportsAllDrives: 'true',
    fields: 'id',
  })
  const response = await request({
    file,
    url: `${GOOGLE_API}/drive/v2/files/${id}?${params.toString()}`,
    init: {
      method: 'PATCH',
      headers: { 'If-Match': etag, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: requestedName }),
    },
  })
  if (!response.ok) statusError(response)
  cancelResponseBody(response)
}
