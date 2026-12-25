import { Readable } from 'node:stream'
import { ensureGoogleAppFolder, getAuthedGoogleClient } from '../google/google.service.js'
import type { ObjectInfo, Session, StorageContext } from './provider.js'

// Uploads start in My Drive's root, never in 9drive or a tracked user folder.
// Sync only walks the latter. appDataFolder cannot be moved into My Drive.
const api = 'https://www.googleapis.com'
const chunkSize = 16 * 1024 * 1024
const alignment = 256 * 1024

function invalid(message: string): never { throw new Error(`Google compression: ${message}`) }
function fileId(id: string): string {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(id)) invalid('invalid file ID')
  return id
}
function tag(value: string): string {
  // No wildcard, weak ETags, lists or header injection. Preserve the quotes.
  if (typeof value !== 'string' || value.length > 1024 || !/^"[\x21\x23-\x7e\x80-\xff]+"$/.test(value)) invalid('missing or invalid ETag')
  return value
}
function decimal(value: string): bigint {
  if (typeof value !== 'string' || !/^\d{1,30}$/.test(value)) invalid('invalid offset')
  return BigInt(value)
}
function outputMime(mime: string) {
  if (mime !== 'image/webp' && mime !== 'video/mp4') invalid('invalid output MIME type')
}
function stageName(id: string) { return `.9drive-compression-${fileId(id)}` }

// The location is a credential. Never follow redirects or send auth to an
// arbitrary/redirected host, including when resuming persisted sessions.
function sessionUrl(value: string): string {
  let url: URL
  try { url = new URL(value) } catch { return invalid('invalid upload session') }
  if (url.protocol !== 'https:' || !['www.googleapis.com', 'content.googleapis.com'].includes(url.hostname)
      || url.port || url.username || url.password || url.hash || url.pathname !== '/upload/drive/v3/files'
      || url.searchParams.getAll('uploadType').length !== 1 || url.searchParams.get('uploadType') !== 'resumable'
      || url.searchParams.getAll('upload_id').length !== 1 || !url.searchParams.get('upload_id')) {
    invalid('invalid upload session')
  }
  return url.toString()
}

async function request(file: StorageContext, url: string, init: RequestInit = {}): Promise<Response> {
  let headers: Headers
  try {
    const auth = await getAuthedGoogleClient(file.connectedAccount)
    headers = new Headers(await auth.getRequestHeaders() as HeadersInit)
  } catch { return invalid('authorization unavailable') }
  new Headers(init.headers).forEach((value, key) => headers.set(key, value))
  try { return await fetch(url, { ...init, headers, redirect: 'error', signal: AbortSignal.timeout(120_000) }) }
  catch { return invalid('request failed') } // Fetch exceptions may contain a session URL or credentials.
}
function statusError(status: number): never { return invalid(`request failed (${status})`) }
async function json(response: Response): Promise<any> {
  try { return await response.json() } catch { return invalid('invalid provider response') }
}

// v3 removed File.etag and cannot be relied upon to honor If-Match on writes.
// v2 exposes the file metadata ETag. Whether v2 enforces each mutation's
// precondition must be verified against an isolated Drive before rollout.
type Metadata = ObjectInfo & { title: string; parents: Array<{ id: string; isRoot: boolean }> }
async function metadata(file: StorageContext, id: string): Promise<Metadata | null> {
  fileId(id)
  const url = `${api}/drive/v2/files/${id}?fields=id,title,fileSize,mimeType,md5Checksum,etag,parents(id,isRoot),labels(trashed)&supportsAllDrives=true`
  const response = await request(file, url)
  if (response.status === 404) return null
  if (!response.ok) statusError(response.status)
  const data = await json(response)
  if (data?.id !== id || typeof data.fileSize !== 'string' || !/^\d{1,30}$/.test(data.fileSize)
      || typeof data.mimeType !== 'string' || !data.mimeType || typeof data.md5Checksum !== 'string'
      || !/^[a-fA-F0-9]{32}$/.test(data.md5Checksum) || typeof data.title !== 'string'
      || !Array.isArray(data.parents) || data.labels?.trashed === true) invalid('incomplete file metadata')
  const parents = data.parents.map((parent: any) => {
    if (!parent || typeof parent.id !== 'string') return invalid('invalid file parent')
    return { id: fileId(parent.id), isRoot: parent.isRoot === true }
  })
  return { id, size: BigInt(data.fileSize), mimeType: data.mimeType, checksum: data.md5Checksum.toLowerCase(),
    etag: tag(data.etag), title: data.title, parents }
}
function sameStage(info: Metadata | null, id: string, size: bigint, mime: string): boolean {
  return !!info && info.id === id && info.size === size && info.mimeType === mime
    && info.title === stageName(id) && info.parents.length === 1 && info.parents[0].isRoot
}
async function completed(file: StorageContext, state: Session, total: bigint, mime: string): Promise<Session> {
  if (!sameStage(await metadata(file, state.id), state.id, total, mime)) invalid('completed upload not found in staging')
  return { ...state, offset: total.toString(), parts: [] }
}

export async function planId(file: StorageContext, mime: string): Promise<string> {
  outputMime(mime)
  const response = await request(file, `${api}/drive/v3/files/generateIds?count=1&space=drive&type=files`)
  if (!response.ok) statusError(response.status)
  const data = await json(response)
  if (!Array.isArray(data?.ids) || data.ids.length !== 1) invalid('failed to reserve a file ID')
  const id = fileId(data.ids[0])
  if (id === file.providerFileId) invalid('reserved source file ID')
  return id
}

export async function begin(file: StorageContext, id: string, size: bigint, mime: string): Promise<Session> {
  fileId(id); outputMime(mime)
  if (id === file.providerFileId || size <= 0n) invalid('invalid upload')
  const response = await request(file, `${api}/upload/drive/v3/files?uploadType=resumable&fields=id`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Upload-Content-Type': mime, 'X-Upload-Content-Length': size.toString() },
    body: JSON.stringify({ id, name: stageName(id), mimeType: mime, parents: ['root'] }),
  })
  if (!response.ok) statusError(response.status)
  const location = response.headers.get('location')
  if (!location) invalid('missing upload session')
  return { id, upload: sessionUrl(location), offset: '0', parts: [] }
}

function progress(response: Response, total: bigint): bigint {
  const range = response.headers.get('range')
  if (!range) return 0n
  const match = /^bytes=0-(\d{1,30})$/i.exec(range)
  if (!match) return invalid('invalid upload range')
  const offset = BigInt(match[1]) + 1n
  if (offset >= total) invalid('invalid incomplete upload range')
  return offset
}

async function query(file: StorageContext, url: string, total: bigint): Promise<Response> {
  return request(file, url, { method: 'PUT', headers: { 'Content-Length': '0', 'Content-Range': `bytes */${total}` } })
}

export async function append(file: StorageContext, state: Session, chunk: Buffer, total: bigint, mime: string): Promise<Session> {
  fileId(state.id); outputMime(mime)
  const url = sessionUrl(state.upload)
  const start = decimal(state.offset)
  if (state.id === file.providerFileId || total <= 0n || start > total || !Buffer.isBuffer(chunk) || !Array.isArray(state.parts)) invalid('invalid upload state')
  if (start === total) return completed(file, state, total, mime)
  const end = start + BigInt(chunk.length)
  if (!chunk.length || chunk.length > chunkSize || end > total || (end < total && chunk.length !== chunkSize)) invalid('invalid upload chunk')

  const reconcile = async (response: Response): Promise<Session | bigint> => {
    if (response.status === 308) {
      const offset = progress(response, total)
      // We can only account for bytes included in this retry, never guessed data.
      if (offset < start || offset > end) invalid('upload offset conflict')
      return offset
    }
    if (response.ok || response.status === 404 || response.status === 410) {
      // The final reply/session may have been lost; the reserved ID lets us
      // reconcile only a matching, fully uploaded object in our staging area.
      return completed(file, state, total, mime)
    }
    return statusError(response.status)
  }

  const current = await reconcile(await query(file, url, total))
  if (typeof current !== 'bigint') return current
  if (current === end) return { ...state, offset: current.toString(), parts: [] }
  const skip = Number(current - start)
  let length = chunk.length - skip
  // A lost response can leave an unaligned partial chunk. Non-final Drive
  // requests must have a 256 KiB multiple length; acknowledge the remainder
  // and let the caller supply more data on the next request.
  if (end < total) length -= length % alignment
  if (length === 0) return { ...state, offset: current.toString(), parts: [] }
  const sendEnd = current + BigInt(length)
  let response: Response
  try {
    response = await request(file, url, { method: 'PUT', headers: {
      'Content-Type': mime, 'Content-Length': String(length), 'Content-Range': `bytes ${current}-${sendEnd - 1n}/${total}`,
    }, body: chunk.subarray(skip, skip + length) as unknown as BodyInit })
  } catch {
    const retry = await reconcile(await query(file, url, total))
    if (typeof retry === 'bigint' && retry > sendEnd) invalid('upload acknowledged unsent bytes')
    return typeof retry === 'bigint' ? { ...state, offset: retry.toString(), parts: [] } : retry
  }
  if (response.status >= 500) response = await query(file, url, total)
  const result = await reconcile(response)
  if (typeof result !== 'bigint') return result
  if (result > sendEnd) invalid('upload acknowledged unsent bytes')
  return { ...state, offset: result.toString(), parts: [] }
}

export async function abort(_file: StorageContext, state: Session): Promise<void> {
  fileId(state.id); sessionUrl(state.upload); decimal(state.offset)
  // Drive documents no session-cancel endpoint. Abandon the incomplete URI;
  // it expires after one week. Never delete a potentially completed object here.
  // The caller must discard the URI and reconcile/reap a late completion.
}

export async function inspect(file: StorageContext, id: string): Promise<ObjectInfo | null> {
  const info = await metadata(file, id)
  return info && { id: info.id, size: info.size, mimeType: info.mimeType, checksum: info.checksum, etag: info.etag }
}

export async function read(file: StorageContext, id: string, start: bigint, end: bigint, etag: string): Promise<Readable> {
  fileId(id); tag(etag)
  const before = await metadata(file, id)
  if (!before || before.etag !== etag || start < 0n || end < start || end >= before.size) invalid('file changed or invalid range')
  const response = await request(file, `${api}/drive/v3/files/${id}?alt=media&supportsAllDrives=true`, {
    headers: { Range: `bytes=${start}-${end}`, 'Accept-Encoding': 'identity' },
  })
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('content-range') ?? '')
  const length = end - start + 1n
  const declared = response.headers.get('content-length')
  const encoding = response.headers.get('content-encoding')
  // A server may ignore Range and return 200 only when that is exactly the
  // whole requested object. Never accept a 200 for a genuinely partial read.
  const exactRange = response.status === 206 && match && BigInt(match[1]) === start
    && BigInt(match[2]) === end && BigInt(match[3]) === before.size
  const fullObject = response.status === 200 && start === 0n && end + 1n === before.size && !response.headers.has('content-range')
  if ((!exactRange && !fullObject) || !response.body
      || (declared !== null && (!/^\d+$/.test(declared) || BigInt(declared) !== length))
      || (encoding !== null && encoding.toLowerCase() !== 'identity')) {
    await response.body?.cancel().catch(() => {})
    return invalid('invalid download range')
  }
  const body = Readable.from(response.body as unknown as AsyncIterable<Uint8Array>)
  // The metadata ETag is not the media representation's ETag. Check it before
  // and after streaming instead of comparing unlike ETags. Consumers must
  // discard all bytes on stream error; the second check happens before EOF.
  return Readable.from((async function* () {
    let received = 0n
    let lastByte: Buffer | undefined
    try {
      for await (const value of body) {
        const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array)
        received += BigInt(buffer.length)
        if (received > length) invalid('download exceeded range')
        if (!buffer.length) continue
        // Keep the final byte back until the version check succeeds. A client
        // receiving Content-Length bytes can otherwise regard a response as
        // complete before a late stream error is delivered.
        if (lastByte) yield lastByte
        if (buffer.length > 1) yield buffer.subarray(0, -1)
        lastByte = Buffer.from(buffer.subarray(-1))
      }
      if (received !== length) invalid('incomplete download')
      const after = await metadata(file, id)
      if (!after || after.etag !== etag) invalid('file changed during download')
      if (lastByte) yield lastByte
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Google compression:')) throw error
      invalid('download failed')
    } finally { body.destroy() }
  })())
}

export async function remove(file: StorageContext, id: string, etag: string): Promise<void> {
  fileId(id); tag(etag)
  // Opt in only after an isolated real-Drive test establishes that v2 DELETE
  // rejects stale If-Match. This must gate cleanup as well as publication.
  if (process.env.COMPRESSION_DRIVE_CONDITIONAL_WRITES !== 'true') invalid('conditional writes not verified')
  // Do not emulate a conditional delete with a racy get-then-delete. v2 uses
  // the metadata ETag as its If-Match validator, unlike Drive v3.
  const response = await request(file, `${api}/drive/v2/files/${id}?supportsAllDrives=true`, {
    method: 'DELETE', headers: { 'If-Match': etag },
  })
  if (response.status === 404) return
  if (!response.ok) statusError(response.status)
}

export async function promote(file: StorageContext, id: string, name: string, etag: string): Promise<void> {
  fileId(id); tag(etag)
  if (process.env.COMPRESSION_DRIVE_CONDITIONAL_WRITES !== 'true') invalid('conditional writes not verified')
  // The publication transaction already points file.providerFileId at this
  // output. Its staging name, parent and ETag are the mutation preconditions.
  if (typeof name !== 'string' || !name || Array.from(name).length > 255 || /[\x00-\x1f\x7f]/.test(name)) invalid('invalid promotion')
  const info = await metadata(file, id)
  if (!info) invalid('file changed before promotion')
  let folder: string
  try { folder = fileId(file.targetFolder ?? await ensureGoogleAppFolder(file.connectedAccount)) }
  catch { return invalid('app folder unavailable') }
  if (info.title === name && info.parents.length === 1 && info.parents[0].id === folder &&
    (info.etag === etag || (file.checksum && file.checksum === info.checksum))) return
  if (info.etag !== etag) invalid('file changed before promotion')
  if (info.title !== stageName(id) || info.parents.length !== 1 || !info.parents[0].isRoot) invalid('file is not in staging')
  const params = new URLSearchParams({ addParents: folder, removeParents: info.parents[0].id, supportsAllDrives: 'true', fields: 'id' })
  const response = await request(file, `${api}/drive/v2/files/${id}?${params}`, {
    method: 'PATCH', headers: { 'If-Match': etag, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: name }),
  })
  if (!response.ok) statusError(response.status)
}
