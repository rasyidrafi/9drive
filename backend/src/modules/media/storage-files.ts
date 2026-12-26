import { createHash, randomBytes } from 'node:crypto'
import { constants, promises as fs } from 'node:fs'
import path from 'node:path'
import { mediaConfig } from '../../config/media.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { maxResultBytes as MAX_BYTES } from './profile.js'
import { MIN_WEBP_BYTES } from './storage-webp.js'

// WHY: Keep a best-effort watermark for other filesystem writers, not a reservation.
const MIN_FREE_BYTES = 536_870_912n
const ZERO_BLOCKS = 0n
// WHY: The job ID lets cleanup lock the publisher's row; the nonce makes retries immutable.
const KEY = /^v1-([A-Za-z0-9_-]{1,36})-[0-9a-f]{16}-([0-9a-f]{64})\.webp$/
const JOB_ID = /^[A-Za-z0-9_-]{1,36}$/
const NONCE_BYTES = 8
const TEMP_PREFIX = '.tmp-'
const DIRECTORY_MODE = 0o700
const OUTPUT_MODE = 0o600
const UNAVAILABLE_ERRNOS = [
  'ENOSPC',
  'EDQUOT',
  'EROFS',
  'EIO',
  'ENODEV',
  'ENXIO',
  'ESTALE',
  'EACCES',
  'EPERM',
  'ENOENT',
]

export function directory(): string | null {
  const configured = mediaConfig.outputDirectory
  return configured != null && configured !== '' ? path.resolve(configured) : null
}

export function unavailable(): HttpError {
  return new HttpError(
    HTTP.SERVICE_UNAVAILABLE,
    'MEDIA_STORAGE_UNAVAILABLE',
    'Media output storage is unavailable.',
  )
}

export function hasErrno(error: unknown, codes: readonly string[]): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    codes.includes(error.code)
  )
}

export function outputName(name: string) {
  const temp = name.startsWith(TEMP_PREFIX)
  const key = temp ? name.slice(TEMP_PREFIX.length) : name
  const match = KEY.exec(key)
  return match ? { temp, key, id: match[1] } : null
}

// WHY: Use unprivileged free space and fail closed so an unavailable mount cannot trigger repairs.
export async function requireOutputSpace(dir: string, bytes: number): Promise<void> {
  try {
    const info = await fs.stat(dir)
    if (!info.isDirectory()) throw unavailable()
    const space = await fs.statfs(dir, { bigint: true })
    if (
      space.bsize <= ZERO_BLOCKS ||
      space.bavail < ZERO_BLOCKS ||
      space.bavail * space.bsize < MIN_FREE_BYTES + BigInt(bytes) ||
      (space.files > ZERO_BLOCKS && space.ffree <= ZERO_BLOCKS)
    )
      throw unavailable()
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw unavailable()
  }
}

async function syncDirectory(dir: string): Promise<void> {
  const handle = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function ensureDirectory(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: DIRECTORY_MODE })
  if (dir !== path.parse(dir).root) await fs.chmod(dir, DIRECTORY_MODE)
  // WHY: The configured path can contain symlinks, and a concurrent mkdir may not have synced its parents yet.
  const physical = await fs.realpath(dir)
  const synced = new Set<string>()
  for (const name of [dir, physical]) {
    let current = path.dirname(name)
    for (;;) {
      if (!synced.has(current)) {
        await syncDirectory(current)
        synced.add(current)
      }
      const parent = path.dirname(current)
      if (parent === current) break
      current = parent
    }
  }
}

function digest(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

async function writeTemporary(file: fs.FileHandle, data: Buffer): Promise<void> {
  await file.writeFile(data)
  await file.sync()
  await file.close()
}

// WHY: The caller holds the job row lock through commit; cleanup reconciles crash leftovers under that lock.
export async function writeOutput(
  dir: string,
  { id, data }: { id: string; data: Buffer },
): Promise<string> {
  if (!JOB_ID.test(id)) throw new Error('Invalid media job id')
  const checksum = digest(data)
  const key = `v1-${id}-${randomBytes(NONCE_BYTES).toString('hex')}-${checksum}.webp`
  const target = path.join(dir, key)
  const temp = path.join(dir, `${TEMP_PREFIX}${key}`)
  let handle: fs.FileHandle | undefined
  try {
    await ensureDirectory(dir)
    await requireOutputSpace(dir, data.length)
    handle = await fs.open(temp, 'wx', OUTPUT_MODE)
    await writeTemporary(handle, data)
    handle = undefined
    // WHY: link is atomic without overwriting; flush the directory before committing the DB pointer.
    await fs.link(temp, target)
    await fs.unlink(temp)
    await syncDirectory(dir)
    return key
  } catch (error) {
    // WHY: Space and mount state can change after statfs; do not disclose OS details.
    if (hasErrno(error, UNAVAILABLE_ERRNOS)) throw unavailable()
    throw error
  } finally {
    if (handle) await handle.close().catch(() => undefined)
    await fs.unlink(temp).catch(() => undefined)
  }
}

async function readBounded(handle: fs.FileHandle): Promise<Buffer | null> {
  const stat = await handle.stat()
  if (!stat.isFile() || stat.size < MIN_WEBP_BYTES || stat.size > MAX_BYTES) return null
  // WHY: Read at most one byte beyond the stat size, even if the file grows.
  const data = Buffer.alloc(stat.size + 1)
  let length = 0
  while (length < data.length) {
    const { bytesRead } = await handle.read(data, length, data.length - length, length)
    if (bytesRead === 0) break
    length += bytesRead
  }
  return length === stat.size ? data.subarray(0, length) : null
}

async function repairable(dir: string): Promise<null> {
  // WHY: Preserve completed pointers during mount trouble to avoid fanning out provider reads.
  await requireOutputSpace(dir, MAX_BYTES)
  return null
}

export async function readOutput(key: string): Promise<Buffer | null> {
  const dir = directory()
  const match = typeof key === 'string' ? KEY.exec(key) : null
  if (!match) return null
  if (dir === null) throw unavailable()
  let handle: fs.FileHandle | undefined
  try {
    handle = await fs.open(
      path.join(dir, key),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    const result = await readBounded(handle)
    if (result === null || digest(result) !== match[2]) return await repairable(dir)
    return result
  } catch (error) {
    if (error instanceof HttpError) throw error
    if (hasErrno(error, ['ENOENT', 'ELOOP'])) return await repairable(dir)
    throw unavailable()
  } finally {
    if (handle) await handle.close().catch(() => undefined)
  }
}
