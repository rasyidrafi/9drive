import { workerCapacityCode } from '../workers/capacity.js'
import { acknowledgeUpload, canAcknowledgePut } from '../workers/verify-upload.js'
import { sourceFields, oneCondition, matchesSource, sourceHeaders } from '../workers/source-ticket.js'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdtemp, open, readdir, rm, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { validateRoot } from '../workers/direct-scratch.js'
import {
  ARCHIVE_OVERHEAD_BYTES,
  centralHeader,
  dataDescriptor,
  endRecord,
  localHeader,
  MAX_ARCHIVE_BYTES,
  MAX_ZIP_VALUE,
} from './zip-format'

const MAX = MAX_ZIP_VALUE
const MAX_INPUT_BYTES = MAX_ARCHIVE_BYTES - ARCHIVE_OVERHEAD_BYTES
const CAPACITY_RELEASE_TIMEOUT_MS = 5000
const MAX_LEASE_LENGTH = 512
const MAX_ENTRIES = 65535
const MAX_INPUT_NAME_LENGTH = 4096
const MAX_URL_LENGTH = 8192
const MAX_NAME_BYTES = 1024
const CRC_BITS = 8
const CRC_POLYNOMIAL = 0xedb88320
const NO_CONTENT = 204
const PRIVATE_FILE_MODE = 0o600
const PRIVATE_MODE_MASK = 0o077
const ARCHIVE_SCRATCH_MAX_AGE_MS = 3_600_000
const INPUT_PREFETCH = 4
const GRANT_SAFETY_MARGIN_MS = 5_000
const MS_PER_SECOND = 1_000

class InsufficientCapacityError extends Error {}

async function checkCapacity(root: string, plannedBytes: number): Promise<void> {
  const space = await statfs(root, { bigint: true })
  if (space.bavail * space.bsize < BigInt(plannedBytes)) throw new InsufficientCapacityError()
}

export async function cleanupArchiveScratch(root: string) {
  await validateRoot(root)
  for (const name of await readdir(root)) {
    if (!/^archive-[a-zA-Z0-9]{6}$/.test(name)) continue
    const path = join(root, name)
    const info = await lstat(path).catch(() => undefined)
    if (info?.isDirectory() && info.uid === process.getuid?.() && (info.mode & PRIVATE_MODE_MASK) === 0 &&
        Date.now() - info.mtimeMs > ARCHIVE_SCRATCH_MAX_AGE_MS) await rm(path, { recursive: true, force: true })
  }
}

function isCapacityError(error: unknown): boolean {
  return error instanceof InsufficientCapacityError || workerCapacityCode(error) !== undefined
}
const claimSchema = z.object({
  lease: z.string().min(1).max(MAX_LEASE_LENGTH),
  count: z.number().int().min(0).max(MAX_ENTRIES),
  totalBytes: z.number().int().min(0).max(MAX_INPUT_BYTES),
})
const inputSchema = z.object({
  name: z.string().min(1).max(MAX_INPUT_NAME_LENGTH),
  url: z.string().max(MAX_URL_LENGTH),
  bytes: z.number().int().min(0).max(MAX),
  digest: z.string().regex(/^[a-fA-F0-9]{64}$/),
  ...sourceFields,
}).refine(oneCondition)
const signSchema = z.object({
  url: z.string().max(MAX_URL_LENGTH),
  headers: z.record(z.string(), z.string()),
})

function httpsUrl(value: string): URL {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash)
    throw new Error('Invalid HTTPS URL')
  return url
}
function filename(value: string): string {
  const parts = value
    .replaceAll('\\', '/')
    .split('/')
    .filter((part) => part !== '' && part !== '.' && part !== '..')
    .map((part) => part.replace(/[\x00-\x1f\x7f:]/g, '_'))
  const result = parts.join('/') || 'file'
  if (Buffer.byteLength(result) > MAX_NAME_BYTES) throw new Error('Filename too long')
  return result
}
function crcUpdate(crc: number, data: Uint8Array): number {
  for (const byte of data) {
    crc ^= byte
    for (let bit = 0; bit < CRC_BITS; bit++) crc = (crc >>> 1) ^ (CRC_POLYNOMIAL & -(crc & 1))
  }
  return crc >>> 0
}

type PostRequest = { path: string; body: object; signal: AbortSignal }
type Post = (request: PostRequest) => Promise<Response>
type PreparedInput = { input: z.infer<typeof inputSchema>; freshUntil?: number }

function grantFreshUntil(url: string, requestedAt: number): number | undefined {
  const params = new URL(url).searchParams
  const expires = params.get('X-Amz-Expires')
  if (expires === null) return undefined
  if (!/^[1-9][0-9]{0,5}$/.test(expires)) return 0
  const date = params.get('X-Amz-Date')
  const dateShape = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/
  if (date !== null && !dateShape.test(date)) return 0
  const signedAt = date === null ? requestedAt : Date.parse(date.replace(dateShape, '$1-$2-$3T$4:$5:$6Z'))
  if (!Number.isFinite(signedAt)) return 0
  return Math.min(signedAt, requestedAt) + Number(expires) * MS_PER_SECOND - GRANT_SAFETY_MARGIN_MS
}

async function requestInput(index: number, { post, signal }: Pick<ArchiveBuild, 'post' | 'signal'>): Promise<PreparedInput> {
  const requestedAt = Date.now()
  const response = await post({ path: '/archive/input', body: { index }, signal })
  if (!response.ok) throw new Error('Input request failed')
  const input = inputSchema.parse(await response.json())
  return { input, freshUntil: grantFreshUntil(input.url, requestedAt) }
}

function grantIsFresh(prepared: PreparedInput): boolean {
  return prepared.freshUntil === undefined || prepared.freshUntil > Date.now()
}

async function copyInput(options: {
  input: z.infer<typeof inputSchema>
  signal: AbortSignal
  write: (buffer: Buffer) => Promise<void>
}): Promise<{ crc: number; bytes: number }> {
  const { input, signal, write } = options
  const source = await fetch(httpsUrl(input.url), {
    headers: { ...sourceHeaders(input), 'accept-encoding': 'identity' }, credentials: 'omit', decompress: false,
    redirect: 'error',
    signal,
  })
  if (!source.ok || !source.body || !matchesSource(source, input) || ![null, 'identity'].includes(source.headers.get('content-encoding'))) {
    await source.body?.cancel().catch(() => undefined)
    throw new Error('Input download failed')
  }
  let bytes = 0
  let crc: number = MAX
  const inputHash = createHash('sha256')
  for await (const chunk of source.body as unknown as AsyncIterable<Uint8Array>) {
    bytes += chunk.length
    if (bytes > input.bytes) throw new Error('Input size mismatch')
    crc = crcUpdate(crc, chunk)
    inputHash.update(chunk)
    await write(Buffer.from(chunk))
  }
  if (bytes !== input.bytes || inputHash.digest('hex') !== input.digest.toLowerCase())
    throw new Error('Input verification failed')
  crc = (crc ^ MAX) >>> 0
  return { crc, bytes }
}

type ArchiveBuild = {
  file: Awaited<ReturnType<typeof open>>
  job: z.infer<typeof claimSchema>
  post: Post
  signal: AbortSignal
}

function archiveWriter({ file, signal, job }: ArchiveBuild) {
  const limitBytes = job.totalBytes + ARCHIVE_OVERHEAD_BYTES
  let offset = 0
  const hash = createHash('sha256')
  const write = async (buffer: Buffer) => {
    signal.throwIfAborted()
    if (offset + buffer.length > limitBytes) throw new Error('Archive too large')
    let written = 0
    while (written < buffer.length) {
      const result = await file.write(buffer, written, buffer.length - written, offset + written)
      if (!result.bytesWritten) throw new Error('Archive write failed')
      written += result.bytesWritten
    }
    offset += buffer.length
    hash.update(buffer)
  }
  return { write, offset: () => offset, digest: () => hash.digest('hex') }
}

function archiveNames() {
  const names = new Set<string>()
  const suffixes = new Map<string, number>()
  return (raw: string) => {
    const original = filename(raw)
    let name = original
    let suffix = suffixes.get(original.toLowerCase()) ?? 2
    while (names.has(name.toLowerCase())) name = `${original} (${suffix++})`
    suffixes.set(original.toLowerCase(), suffix)
    names.add(name.toLowerCase())
    return Buffer.from(name)
  }
}

async function appendEntry(input: z.infer<typeof inputSchema>, context: {
  writer: ReturnType<typeof archiveWriter>; signal: AbortSignal; name: Buffer; central: Buffer[]
}) {
  const { writer, signal, name, central } = context
  const { write } = writer
  const localOffset = writer.offset()
  await write(localHeader(name.length))
  await write(name)
  const { crc, bytes } = await copyInput({ input, signal, write })
  await write(dataDescriptor(crc, bytes))
  central.push(centralHeader({ crc, bytes, nameLength: name.length, localOffset }), name)
}

function prefetchInputs({ job, post, signal }: ArchiveBuild) {
  const pending = new Map<number, Promise<PreparedInput>>()
  const controller = new AbortController()
  const options = { post, signal: AbortSignal.any([signal, controller.signal]) }
  let next = 0
  const fill = () => {
    while (next < job.count && pending.size < INPUT_PREFETCH) {
      const ready = requestInput(next, options)
      // WHY: A prefetched failure must be observed even if an earlier entry fails first.
      ready.catch(() => undefined)
      pending.set(next++, ready)
    }
  }
  const take = async (index: number) => {
    fill()
    const queued = pending.get(index)
    if (!queued) throw new Error('Input request failed')
    pending.delete(index)
    let prepared = await queued
    if (!grantIsFresh(prepared)) prepared = await requestInput(index, options)
    if (!grantIsFresh(prepared)) throw new Error('Input grant expired')
    fill()
    return prepared.input
  }
  return { take, stop: () => controller.abort() }
}

async function writeDirectory(writer: ReturnType<typeof archiveWriter>, { central, count }: { central: Buffer[]; count: number }) {
  const centralOffset = writer.offset()
  for (const entry of central) await writer.write(entry)
  await writer.write(endRecord({ count, centralSize: writer.offset() - centralOffset, centralOffset }))
}

async function buildArchive(options: ArchiveBuild) {
  const { job, signal } = options
  const writer = archiveWriter(options)
  const uniqueName = archiveNames()
  const central: Buffer[] = []
  const inputQueue = prefetchInputs(options)
  let total = 0
  try {
    for (let index = 0; index < job.count; index++) {
      const input = await inputQueue.take(index)
      total += input.bytes
      if (total > job.totalBytes) throw new Error('Input size mismatch')
      await appendEntry(input, { writer, signal, name: uniqueName(input.name), central })
    }
    if (total !== job.totalBytes) throw new Error('Input size mismatch')
    await writeDirectory(writer, { central, count: job.count })
    return { bytes: writer.offset(), digest: writer.digest() }
  } finally {
    inputQueue.stop()
  }
}

async function uploadArchive(options: {
  path: string
  bytes: number
  digest: string
  post: Post
  signal: AbortSignal
}): Promise<void> {
  const { path, bytes, digest, post, signal } = options
  const signed = await post({ path: '/archive/sign', body: { bytes, digest }, signal: signal })
  if (!signed.ok) throw new Error('Signing failed')
  const target = signSchema.parse(await signed.json())
  const uploadHeaders = new Headers(target.headers)
  if (uploadHeaders.has('content-length') && uploadHeaders.get('content-length') !== String(bytes))
    throw new Error('Invalid upload length')
  uploadHeaders.set('content-length', String(bytes))
  const upload = await fetch(httpsUrl(target.url), {
    method: 'PUT',
    credentials: 'omit',
    headers: uploadHeaders,
    body: createReadStream(path),
    duplex: 'half',
    redirect: 'error',
    signal: signal,
  })
  await upload.body?.cancel()
  if (!canAcknowledgePut(upload, uploadHeaders)) throw new Error('Upload failed')
  const complete = await acknowledgeUpload({ bytes, digest, signal }, (verifiedEtag, verifiedLastModified) => post({
    path: '/archive/complete', body: { bytes, digest, verifiedEtag, verifiedLastModified }, signal,
  }))
  if (complete.status !== NO_CONTENT) throw new Error('Completion failed')
}

type ArchiveOptions = { url: string; token: string; root: string; signal: AbortSignal }

async function processArchive(options: ArchiveOptions, request: { job: ArchiveBuild['job']; post: Post }) {
  const { job, post } = request
  const { root, signal } = options
  await cleanupArchiveScratch(root)
  await checkCapacity(root, job.totalBytes + ARCHIVE_OVERHEAD_BYTES)
  const directory = await mkdtemp(join(root, 'archive-'))
  try {
    const path = join(directory, 'archive.zip')
    const file = await open(path, 'wx', PRIVATE_FILE_MODE)
    const proof = await buildArchive({ file, job, post, signal }).finally(async () => await file.close())
    await uploadArchive({ path, ...proof, post, signal })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function coordinator(options: ArchiveOptions, lease: () => string | undefined): Post {
  const base = httpsUrl(options.url)
  if (base.search !== '') throw new Error('Invalid coordinator URL')
  const endpoint = (path: string) => new URL(`${base.pathname.replace(/\/$/, '')}${path}`, base)
  return async ({ path, body, signal }) => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${options.token}`,
      'content-type': 'application/json',
    }
    const current = lease()
    if (current !== undefined) headers['x-transfer-lease'] = current
    return await fetch(endpoint(path), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
      signal,
    })
  }
}

export async function runArchive(options: ArchiveOptions): Promise<boolean> {
  let lease: string | undefined
  const post = coordinator(options, () => lease)
  try {
    const claim = await post({ path: '/archive/claim', body: {}, signal: options.signal })
    if (claim.status === NO_CONTENT) return false
    if (!claim.ok) throw new Error('Claim failed')
    const job = claimSchema.parse(await claim.json())
    lease = job.lease
    await processArchive(options, { job, post })
    return true
  } catch (error: unknown) {
    if (lease !== undefined) {
      await post({ path: '/archive/release', body: isCapacityError(error) ? { capacity: true } : {},
        signal: AbortSignal.timeout(CAPACITY_RELEASE_TIMEOUT_MS) }).catch(() => undefined)
    }
    throw new Error('Archive processing failed')
  }
}
