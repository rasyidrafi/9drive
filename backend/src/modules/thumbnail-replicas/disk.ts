import { createHash, randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, mkdir, open, opendir, realpath, rename, statfs, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { readWebpDimensions } from '../renditions/storyboard-webp.js'
import { byteLimit, revisionSchema, targetSchema, type Cover, type ReplicaClass } from './contract.js'

const faceEdge = 192
const galleryEdge = 384
const sectorBytes = 512
const headerSize = 256
const privateDirectory = 0o700
const privateFile = 0o600
const temporaryFile = /^[a-f0-9-]{36}\.(?:pending|delete)$/
const fileName = /^([a-f0-9]{64})\.cover$/
const maxIndexed = 250_000
const noFollow = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

const webp = {
  riffHeader: 12, chunkHeader: 8, fourcc: 4, minSize: 20, chunkLimit: 16,
  vp8Header: 10, vp8lHeader: 5, vp8xHeader: 10, canvasWidth: 4, canvasHeight: 7,
  dimensionBytes: 3, reservedFlagMask: 0xc3, losslessVersionMask: 0xe0,
}
const publicPermissions = 0o077

type Dimensions = { width: number; height: number }
type ImageScan = { image?: Dimensions; canvas?: Dimensions }

function extendedCanvas(chunk: Buffer, offset: number): Dimensions | undefined {
  if (offset !== webp.riffHeader || chunk.length !== webp.vp8xHeader) return
  if ((chunk[0] & webp.reservedFlagMask) !== 0 || chunk[1] !== 0 || chunk[2] !== 0 || chunk[3] !== 0) return
  return { width: 1 + chunk.readUIntLE(webp.canvasWidth, webp.dimensionBytes),
    height: 1 + chunk.readUIntLE(webp.canvasHeight, webp.dimensionBytes) }
}

function imageDimensions(chunk: Buffer, type: string): Dimensions | undefined {
  if (type === 'VP8 ' && (chunk.length < webp.vp8Header || (chunk[0] & 1) !== 0)) return
  if (type === 'VP8L' && (chunk.length < webp.vp8lHeader || (chunk[webp.fourcc] & webp.losslessVersionMask) !== 0)) return
  const dimensions = readWebpDimensions(chunk, type)
  if (!dimensions || dimensions.width < 1 || dimensions.height < 1) return
  return dimensions
}

function scanChunk(state: ImageScan, { type, chunk, offset }: { type: string; chunk: Buffer; offset: number }): boolean {
  if (type === 'VP8X') {
    state.canvas = extendedCanvas(chunk, offset)
    return state.canvas !== undefined
  }
  if (type === 'VP8 ' || type === 'VP8L') {
    if (state.image) return false
    state.image = imageDimensions(chunk, type)
    return state.image !== undefined
  }
  return state.canvas !== undefined && ['ICCP', 'ALPH', 'EXIF', 'XMP '].includes(type)
}

function scanWebp(bytes: Buffer): ImageScan | undefined {
  if (bytes.length < webp.minSize || bytes.toString('ascii', 0, webp.fourcc) !== 'RIFF' ||
    bytes.readUInt32LE(webp.fourcc) + webp.chunkHeader !== bytes.length ||
    bytes.toString('ascii', webp.chunkHeader, webp.riffHeader) !== 'WEBP') return
  let offset: number = webp.riffHeader
  let chunks = 0
  const state: ImageScan = {}
  while (offset < bytes.length) {
    if (++chunks > webp.chunkLimit || offset + webp.chunkHeader > bytes.length) return
    const type = bytes.toString('ascii', offset, offset + webp.fourcc)
    const length = bytes.readUInt32LE(offset + webp.fourcc)
    const start = offset + webp.chunkHeader
    const end = start + length
    if (end + (length & 1) > bytes.length || !scanChunk(state, { type, chunk: bytes.subarray(start, end), offset })) return
    offset = end + (length & 1)
  }
  return state
}

function matchingImage(state: ImageScan | undefined, edge: number) {
  const image = state?.image
  if (!image || image.width > edge || image.height > edge) return false
  const canvas = state.canvas
  return !canvas || (canvas.width === image.width && canvas.height === image.height)
}

function matchesReceipt(cover: Cover, bytes: Buffer) {
  const { digest, bytes: expected, mime } = cover.artifact.receipt
  return mime === 'image/webp' && expected === bytes.length && expected <= byteLimit(cover.task) &&
    (cover.task === 'people.thumbnail') === (cover.target.kind === 'people') &&
    createHash('sha256').update(bytes).digest('hex') === digest
}

export function validReplica(cover: Cover, bytes: Buffer) {
  const edge = cover.target.kind === 'people' ? faceEdge : galleryEdge
  return matchesReceipt(cover, bytes) && matchingImage(scanWebp(bytes), edge)
}

async function ensurePrivateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: privateDirectory })
  const stat = await lstat(path)
  if (!stat.isDirectory() || (stat.mode & publicPermissions) !== 0 || stat.uid !== process.getuid?.() || await realpath(path) !== path)
    throw new Error('Unsafe thumbnail storage directory')
}

function sameTarget(left: Cover['target'], right: Cover['target']) {
  return left.userId === right.userId && left.kind === right.kind && left.id === right.id &&
    left.frame === right.frame && !!left.ignored === !!right.ignored
}

function header(cover: Cover) {
  const encoded = Buffer.from(JSON.stringify(targetSchema.parse(cover.target)))
  if (encoded.length >= headerSize) throw new Error('Invalid thumbnail identity')
  const block = Buffer.alloc(headerSize, ' ')
  encoded.copy(block)
  return block
}

type Budget = { bytes: number; floor: number }
type DiskOptions = { root: string; kind: ReplicaClass; budget: Budget }
type Entry = { allocated: number; size: number }

function safeFile(info: Stats) {
  return info.isFile() && !(info.mode & publicPermissions) && info.nlink === 1 && info.uid === process.getuid?.()
}

async function readExact(file: Awaited<ReturnType<typeof open>>, buffer: Buffer) {
  let offset = 0
  while (offset < buffer.length) {
    const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset)
    if (!bytesRead) return false
    offset += bytesRead
  }
  return true
}

function parseIdentity(block: Buffer, kind: ReplicaClass) {
  let value: unknown
  try { value = JSON.parse(block.toString()) } catch { return }
  const parsed = targetSchema.safeParse(value)
  if (parsed.success && parsed.data.kind === kind) return parsed.data
}

function isMissingOrLink(error: unknown) {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ELOOP')
}

function validStoredSize(info: Stats, cover: Cover) {
  const size = cover.artifact.receipt.bytes
  return safeFile(info) && Number.isSafeInteger(size) && size > 0 &&
    info.size === headerSize + size && size <= byteLimit(cover.task)
}

// DESIGN: One API process owns writes. The private header is for cleanup after a restart.
// DESIGN: Only a newly authorized database receipt can locate and validate the WebP.
export class ReplicaDisk {
  private readonly entries = new Map<string, Entry>()
  private used = 0
  private mutation: Promise<void> = Promise.resolve()
  private readonly directory: string

  readonly kind: ReplicaClass
  private readonly budget: Budget

  private constructor({ root, kind, budget }: DiskOptions) {
    this.kind = kind
    this.budget = budget
    this.directory = join(resolve(root), kind)
  }

  static async create(options: DiskOptions) {
    await ensurePrivateDirectory(resolve(options.root))
    const disk = new ReplicaDisk(options)
    await disk.restore()
    return disk
  }

  private path(revision: string) {
    return join(this.directory, `${revisionSchema.parse(revision)}.cover`)
  }

  private async restore() {
    await ensurePrivateDirectory(this.directory)
    for await (const entry of await opendir(this.directory)) {
      if (temporaryFile.test(entry.name)) {
        if (!entry.isFile() && !entry.isSymbolicLink()) throw new Error('Unsafe thumbnail journal entry')
        await unlink(join(this.directory, entry.name))
        continue
      }
      const revision = fileName.exec(entry.name)?.[1]
      if (revision === undefined) continue
      const info = await lstat(this.path(revision))
      if (!safeFile(info)) throw new Error('Unsafe thumbnail file')
      this.used += info.blocks * sectorBytes
      if (this.entries.size >= maxIndexed) throw new Error('Thumbnail storage index limit')
      this.entries.set(revision, { allocated: info.blocks * sectorBytes, size: info.size - headerSize })
    }
  }

  private serialize<T>(work: () => Promise<T>) {
    const result = this.mutation.then(work)
    this.mutation = result.then(() => undefined, () => undefined)
    return result
  }

  stats() {
    return { entries: this.entries.size, allocated: this.used, budget: this.budget.bytes }
  }

  has(cover: Cover) {
    return cover.target.kind === this.kind && this.entries.get(cover.revision)?.size === cover.artifact.receipt.bytes
  }

  async canFit(cover: Cover) {
    if (cover.target.kind !== this.kind || !revisionSchema.safeParse(cover.revision).success ||
      !Number.isSafeInteger(cover.artifact.receipt.bytes) || cover.artifact.receipt.bytes <= 0 ||
      cover.artifact.receipt.bytes > byteLimit(cover.task) ||
      (cover.task === 'people.thumbnail') !== (this.kind === 'people')) return false
    const space = await statfs(this.directory)
    const required = Math.ceil((headerSize + cover.artifact.receipt.bytes) / space.bsize) * space.bsize
    return (this.entries.has(cover.revision) || this.entries.size < maxIndexed) &&
      this.used + required <= this.budget.bytes && space.bavail * space.bsize - required >= this.budget.floor
  }

  async identity(revision: string) {
    try {
      const file = await open(this.path(revision), noFollow)
      try {
        if (!safeFile(await file.stat())) return
        const block = Buffer.alloc(headerSize)
        if (!await readExact(file, block)) return
        return parseIdentity(block, this.kind)
      } finally { await file.close() }
    } catch (error) {
      if (isMissingOrLink(error)) return
      throw error
    }
  }

  revisions() { return this.entries.keys() }

  private async readFile(cover: Cover) {
    const file = await open(this.path(cover.revision), noFollow)
    try {
      const size = cover.artifact.receipt.bytes
      if (!validStoredSize(await file.stat(), cover)) return
      const block = Buffer.alloc(headerSize + size)
      if (!await readExact(file, block)) return
      const target = parseIdentity(block.subarray(0, headerSize), this.kind)
      const bytes = block.subarray(headerSize)
      if (target && sameTarget(target, cover.target) && validReplica(cover, bytes)) return bytes
    } finally { await file.close() }
  }

  async read(cover: Cover) {
    if (!this.has(cover)) return
    const entry = this.entries.get(cover.revision)
    if (!entry) return
    try {
      const bytes = await this.readFile(cover)
      if (bytes) return bytes
    } catch (error) {
      // WHY: Temporary I/O failures are misses, not evidence of corruption.
      if (!isMissingOrLink(error)) return
    }
    await this.remove(cover.revision, entry).catch(() => undefined)
    return
  }

  remove(revision: string, expected?: Entry) {
    return this.serialize(async () => {
      const entry = this.entries.get(revision)
      if (!entry || (expected && entry !== expected)) return
      const tombstone = join(this.directory, `${randomUUID()}.delete`)
      try {
        await rename(this.path(revision), tombstone)
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      }
      await unlink(tombstone).catch((error: unknown) => {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      })
      this.entries.delete(revision)
      this.used -= entry.allocated
    })
  }

  private accepts(cover: Cover, bytes: Buffer) {
    return cover.target.kind === this.kind && revisionSchema.safeParse(cover.revision).success &&
      targetSchema.safeParse(cover.target).success && validReplica(cover, bytes)
  }

  private fitsAllocated(info: Stats, available: number) {
    return safeFile(info) && this.used + info.blocks * sectorBytes <= this.budget.bytes && available >= this.budget.floor
  }

  put({ cover, bytes, current }: { cover: Cover; bytes: Buffer; current: () => Promise<boolean> }) {
    if (bytes.length > byteLimit(cover.task)) return Promise.resolve(false)
    cover = structuredClone(cover)
    bytes = Buffer.from(bytes)
    return this.serialize(async () => {
      if (!this.accepts(cover, bytes)) return false
      if (!await this.canFit(cover)) return false
      const temp = join(this.directory, `${randomUUID()}.pending`)
      const file = await open(temp, 'wx', privateFile)
      try {
        await file.writeFile(Buffer.concat([header(cover), bytes]))
        await file.sync()
        const info = await file.stat()
        const allocated = info.blocks * sectorBytes
        const space = await statfs(this.directory)
        if (!this.fitsAllocated(info, space.bavail * space.bsize) || !await current()) return false
        await rename(temp, this.path(cover.revision))
        this.used += allocated - (this.entries.get(cover.revision)?.allocated ?? 0)
        this.entries.set(cover.revision, { size: bytes.length, allocated })
        return true
      } finally {
        await file.close()
        await unlink(temp).catch(() => undefined)
      }
    })
  }
}
