import { prisma } from '../../config/prisma.js'
import { sourceVersion } from '../media/version.js'
import { open, unlink, type FileHandle } from 'node:fs/promises'
import { Writable } from 'node:stream'
import { threeArgumentCallback } from '../../utils/positional-callback.js'
import { pipeline } from 'node:stream/promises'
import { HttpError } from '../../utils/http-error.js'
import { provider } from '../compression/provider.js'
import { maxInputBytes, renditionKind } from './queue.js'
import { abortable, abortFailure, assertNotAborted, changed, openSource, unavailable, type OpenedSource, type SourceFile, type SourceRange } from './source-provider.js'

type Provider = ReturnType<typeof provider>
type ObjectInfo = NonNullable<Awaited<ReturnType<Provider['inspect']>>>
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)
const EMPTY_SOURCE_BYTES = 0n
const PRIVATE_SOURCE_MODE = 0o600

function sameInfo(first: ObjectInfo, second: ObjectInfo): boolean {
  return first.id === second.id && first.size === second.size && first.mimeType === second.mimeType &&
    first.checksum === second.checksum && first.etag === second.etag
}

export async function inspectVersion(file: SourceFile, { store, total, signal }: SourceRange & { store: Provider }): Promise<ObjectInfo> {
  let info: Awaited<ReturnType<Provider['inspect']>>
  try {
    info = await abortable(signal, { work: () => store.inspect(file, file.providerFileId) })
  } catch {
    if (signal.aborted) throw abortFailure(signal)
    throw unavailable()
  }
  if (!info || info.id !== file.providerFileId || info.size !== total ||
      typeof info.etag !== 'string' || !info.etag) throw changed()
  if (!await matchesPublishedOutput(file, info)) throw changed()
  if (!hasExpectedMimeType(info, file.mimeType)) throw changed()
  return info
}

/* WHY: An immutable compression key can lose its S3 ETag. Only accept a blank
 * validator when the committed version, SHA-256, size and provider timestamp all match. */
async function matchesPublishedOutput(file: SourceFile, info: ObjectInfo) {
  if (hasExpectedChecksum(info, file.checksum)) return true
  if (file.provider !== 's3' || info.etag !== '""' || info.checksum !== info.etag || info.modifiedMs === undefined ||
      file.compressedVersion !== sourceVersion(file) || file.contentSha256 == null || file.checksum == null) return false
  const published = await prisma.compressionJob.findFirst({ where: {
    userId: file.userId, fileId: file.id, status: 'completed', objectId: info.id, sha256: file.contentSha256,
    outputBytes: info.size, outputMime: file.mimeType, outputEtag: file.checksum, outputModifiedAt: new Date(info.modifiedMs),
  }, select: { id: true } })
  return published !== null
}

function hasExpectedChecksum(info: ObjectInfo, checksum: SourceFile['checksum']): boolean {
  const expected = checksum ?? ''
  if (expected === '') return true
  return typeof info.checksum === 'string' && info.checksum !== '' && info.checksum.toLowerCase() === expected.toLowerCase()
}

function hasExpectedMimeType(info: ObjectInfo, mimeType: string): boolean {
  return !info.mimeType || info.mimeType.toLowerCase() === mimeType.toLowerCase()
}

function isStageableFile(file: SourceFile): boolean {
  return file.status === 'active' && file.deletedAt === null &&
    typeof file.providerFileId === 'string' && file.providerFileId !== '' &&
    typeof file.mimeType === 'string' && file.mimeType !== ''
}

function validateSource(file: SourceFile, prefixBytes: bigint | undefined): bigint {
  if (!isStageableFile(file)) throw changed()
  const limit = BigInt(maxInputBytes(renditionKind(file) ?? 'video'))
  if (typeof file.sizeBytes !== 'bigint' || file.sizeBytes <= EMPTY_SOURCE_BYTES ||
      file.sizeBytes > limit || file.sizeBytes > MAX_SAFE_BIGINT) throw changed()
  if (prefixBytes !== undefined && (typeof prefixBytes !== 'bigint' || prefixBytes <= EMPTY_SOURCE_BYTES)) throw changed()

  return file.sizeBytes
}

function sourceStore(file: SourceFile): Provider {
  // WHY: The provider checks owner, account, connection status and provider identity.
  try { return provider(file) } catch { throw changed() }
}

type StagedWriter = { handle: FileHandle; position: number; length: bigint; received: bigint; signal: AbortSignal }

async function writeBytes(output: StagedWriter, bytes: Buffer): Promise<void> {
  let offset = 0
  const ceiling = Number(output.length)
  while (offset < bytes.length) {
    const { bytesWritten } = await output.handle.write(bytes, offset, bytes.length - offset, output.position)
    if (bytesWritten <= 0) throw unavailable()
    offset += bytesWritten
    output.position += bytesWritten
    if (output.position > ceiling) throw unavailable()
  }
}

async function writeChunk(output: StagedWriter, chunk: unknown): Promise<void> {
  assertNotAborted(output.signal)
  if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) throw unavailable()
  const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  if (bytes.length === 0) return
  output.received += BigInt(bytes.length)
  if (output.received > output.length) throw unavailable()
  await writeBytes(output, bytes)
}

async function copySource(source: OpenedSource, output: StagedWriter): Promise<void> {
  const { signal } = output
  const sink = new Writable({
    write: threeArgumentCallback(([chunk, , callback]: [unknown, BufferEncoding, (error?: Error | null) => void]) => {
      void writeChunk(output, chunk).then(() => callback(), (error: unknown) => callback(error instanceof Error ? error : unavailable()))
    }),
  })
  try {
    await pipeline(source.body, sink, { signal })
  } catch {
    if (signal.aborted) throw abortFailure(signal)
    throw unavailable()
  }
}

async function transfer(file: SourceFile, options: SourceRange & { store: Provider; handle: FileHandle }): Promise<ObjectInfo> {
  const { length, signal, handle } = options
  assertNotAborted(signal)
  const before = await inspectVersion(file, options)
  assertNotAborted(signal)
  const source = await openSource(file, { ...options, etag: before.etag })
  const output: StagedWriter = { handle, signal, length, received: EMPTY_SOURCE_BYTES, position: 0 }
  try {
    assertNotAborted(signal)
    await copySource(source, output)
  } finally {
    source.close()
  }
  assertNotAborted(signal)
  if (output.received !== length || BigInt(output.position) !== length) throw unavailable()
  return before
}

async function confirmVersion(file: SourceFile, options: SourceRange & { store: Provider; before: ObjectInfo }): Promise<void> {
  assertNotAborted(options.signal)
  // WHY: A replacement during transfer must not be published as the starting version.
  const after = await inspectVersion(file, options)
  if (!sameInfo(options.before, after)) throw changed()
}

async function openDestination(destination: string, signal: AbortSignal): Promise<FileHandle> {
  try { return await open(destination, 'wx', PRIVATE_SOURCE_MODE) } catch {
    if (signal.aborted) throw abortFailure(signal)
    throw unavailable()
  }
}

async function stageFile(file: SourceFile, options: SourceRange & { destination: string; store: Provider }): Promise<void> {
  const { destination, signal } = options
  let handle: FileHandle | undefined = await openDestination(destination, signal)
  let complete = false
  try {
    const before = await transfer(file, { ...options, handle })
    await handle.sync()
    await handle.close()
    handle = undefined
    await confirmVersion(file, { ...options, before })
    assertNotAborted(signal)
    complete = true
  } catch (error) {
    if (signal.aborted) throw abortFailure(signal)
    if (error instanceof HttpError) throw error
    throw unavailable()
  } finally {
    if (handle) await handle.close().catch(() => undefined)
    if (!complete) await unlink(destination).catch(() => undefined)
  }
}

export type StageSourceOptions = {
  destination: string
  signal: AbortSignal
  prefixBytes?: bigint
}

/* DESIGN: Stage privately for worker random access (for example FFmpeg); credentials stay in the backend.
 * DESIGN: Never overwrite the destination, and remove it on cancellation, provider failure or version/byte error. */
export async function stageSource(file: SourceFile, { destination, signal, prefixBytes }: StageSourceOptions): Promise<void> {
  assertNotAborted(signal)
  if (typeof destination !== 'string' || destination === '') throw unavailable()
  const total = validateSource(file, prefixBytes)
  const length = prefixBytes !== undefined && prefixBytes < total ? prefixBytes : total
  const store = sourceStore(file)
  await stageFile(file, { destination, signal, total, length, store })
}
