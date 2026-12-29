import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { type FileHandle, link, lstat, mkdir, open, opendir, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'

const namespace = 'recovery-artifacts-v1'
const keyPattern = /^[a-f0-9]{64}$/
const noBytes = 0n
const privateMask = 0o077
const writeMask = 0o222n
const stagingMode = 0o600
const immutableMode = 0o400
const artifactKeyBytes = 32
const temporaryPattern = /^\.attempt-[a-f0-9]{64}$/

export type PreparedRecoveryArtifact = { artifactKey: string; outputBytes: bigint; digest: string }

async function privateDirectory(root: string): Promise<string> {
  const directory = join(root, namespace)
  await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error
  })
  const stat = await lstat(directory)
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & privateMask) !== 0 ||
    (typeof process.getuid === 'function' && stat.uid !== process.getuid())
  ) {
    throw new Error('Recovery artifact directory is not private')
  }
  await syncDirectory(root)
  return directory
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  )
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

type Preparation = { root: string; source: AsyncIterable<Uint8Array>; maxBytes: bigint; signal: AbortSignal }

async function writeChunk(handle: FileHandle, chunk: Uint8Array) {
  let offset: number = 0
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset)
    if (bytesWritten === 0) throw new Error('Recovery artifact write failed')
    offset += bytesWritten
  }
}

async function writeCandidate(handle: FileHandle, input: Preparation) {
  const hash = createHash('sha256')
  let bytes = noBytes
  for await (const chunk of input.source) {
    input.signal.throwIfAborted()
    bytes += BigInt(chunk.byteLength)
    if (bytes > input.maxBytes) throw new Error('Recovery artifact exceeds limit')
    hash.update(chunk)
    await writeChunk(handle, chunk)
  }
  input.signal.throwIfAborted()
  if (bytes === noBytes) throw new Error('Empty recovery artifact')
  await handle.chmod(immutableMode)
  await handle.sync()
  return { outputBytes: bytes, digest: hash.digest('hex') }
}

async function discard(path: string) {
  await unlink(path).catch(() => undefined)
}

export async function prepareRecoveryArtifact(input: Preparation): Promise<PreparedRecoveryArtifact> {
  if (input.maxBytes <= noBytes) throw new Error('Invalid recovery artifact limit')
  const directory = await privateDirectory(input.root)
  const artifactKey = randomBytes(artifactKeyBytes).toString('hex')
  const temporary = join(directory, `.attempt-${artifactKey}`)
  const destination = join(directory, artifactKey)
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, stagingMode)
  try {
    const result = await writeCandidate(handle, input)
    await handle.close()
    input.signal.throwIfAborted()
    // WHY: A hard link cannot overwrite an existing immutable version.
    await link(temporary, destination)
    try {
      await unlink(temporary)
      await syncDirectory(directory)
    } catch (error) {
      await discard(destination)
      throw error
    }
    return { artifactKey, ...result }
  } finally {
    await handle.close().catch(() => undefined)
    await discard(temporary)
  }
}

export async function cleanupRecoveryAttempts(input: {
  root: string
  olderThan: Date
}): Promise<number> {
  const directory = await privateDirectory(input.root)
  let removed = 0
  for (const name of await readdir(directory)) {
    if (!temporaryPattern.test(name)) continue
    const path = join(directory, name)
    try {
      const stat = await lstat(path)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.mtimeMs >= input.olderThan.getTime())
        continue
      await unlink(path)
      removed += 1
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  if (removed > 0) await syncDirectory(directory)
  return removed
}

function ignoreMissing(error: NodeJS.ErrnoException): null {
  if (error.code !== 'ENOENT') throw error
  return null
}

async function expired(path: string, cutoff: Date) {
  const stat = await lstat(path).catch(ignoreMissing)
  return stat?.isFile() === true && stat.ctimeMs < cutoff.getTime()
}

export async function reconcileRecoveryArtifacts(input: {
  root: string
  olderThan: Date
  signal: AbortSignal
  isReferenced: (key: string) => Promise<boolean>
}) {
  const directory = await privateDirectory(input.root)
  let removed = 0
  for await (const entry of await opendir(directory)) {
    input.signal.throwIfAborted()
    const key = entry.name
    if (!entry.isFile() || (!keyPattern.test(key) && !temporaryPattern.test(key))) continue
    const path = join(directory, key)
    if (!await expired(path, input.olderThan)) continue
    if (keyPattern.test(key) && await input.isReferenced(key)) continue
    await unlink(path).catch(ignoreMissing)
    removed += 1
  }
  if (removed > 0) await syncDirectory(directory)
  return removed
}

export async function openRecoveryArtifact(root: string, artifactKey: string) {
  if (!keyPattern.test(artifactKey)) throw new Error('Invalid recovery artifact key')
  const directory = await privateDirectory(root)
  const handle = await open(join(directory, artifactKey), constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = await handle.stat({ bigint: true })
    if (!isImmutableRegularFile(stat)) throw new Error('Invalid recovery artifact')
    return { handle, size: stat.size }
  } catch (error) {
    await handle.close()
    throw error
  }
}

function isImmutableRegularFile(stat: { isFile: () => boolean; mode: bigint }) {
  return stat.isFile() && (stat.mode & writeMask) === noBytes
}

type ProofInput = { handle: FileHandle; expectedBytes: bigint; expectedDigest: string; signal: AbortSignal }

async function hashArtifact({ handle, expectedBytes, signal }: ProofInput) {
  const hash = createHash('sha256')
  let bytes = noBytes
  const stream = handle.createReadStream({ start: 0, autoClose: false, signal })
  for await (const chunk of stream) {
    const buffer = chunk as Buffer
    bytes += BigInt(buffer.length)
    if (bytes > expectedBytes) return null
    hash.update(buffer)
  }
  return bytes === expectedBytes ? hash.digest('hex') : null
}

export async function verifyRecoveryArtifact(input: ProofInput): Promise<boolean> {
  const { handle, expectedBytes, expectedDigest, signal } = input
  if (expectedBytes <= noBytes || expectedBytes > BigInt(Number.MAX_SAFE_INTEGER) || !keyPattern.test(expectedDigest)) return false
  const before = await handle.stat({ bigint: true })
  if (!isImmutableRegularFile(before) || before.size !== expectedBytes) return false
  if (await hashArtifact(input) !== expectedDigest) return false
  const after = await handle.stat({ bigint: true })
  return !signal.aborted && after.size === before.size && after.mtimeNs === before.mtimeNs && after.ctimeNs === before.ctimeNs
}
