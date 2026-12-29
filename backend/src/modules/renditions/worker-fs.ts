import { lstat, open, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import {
  jobDirectory,
  maxInputBytes,
  releaseSlot,
  renditionKind,
  renditionVersion,
  syncDirectory,
  type Job,
  type OutputNames,
} from './queue.js'
import type { Rendered, SourceFile } from './worker-types.js'

const VERSION_PATTERN = /^[a-f0-9]{64}$/
const MAX_JOB_FILES = 100_000
const EMPTY_SOURCE_BYTES = 0n

type AccountSource = Pick<SourceFile, 'connectedAccountId' | 'userId'> & {
  connectedAccount: SourceFile['connectedAccount'] | null | undefined
}
type DirectoryEntry = { name: string; isDirectory: () => boolean }

export async function list(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

export function isVersionDirectory(entry: DirectoryEntry): boolean {
  return entry.isDirectory() && VERSION_PATTERN.test(entry.name)
}

export async function removeJob(root: string, job: Job): Promise<void> {
  await rm(jobDirectory(root, job), { recursive: true, force: true })
  await syncDirectory(path.join(root, 'jobs', job.kind))
  await releaseSlot(root, { slot: job.slot, token: job.slotToken })
}

function belongsToJob(file: SourceFile, job: Job): boolean {
  return (
    file.id === job.fileId &&
    file.userId === job.userId &&
    file.status === 'active' &&
    file.deletedAt === null
  )
}

function accountMatches(file: AccountSource): boolean {
  const account = file.connectedAccount
  return (
    account !== null &&
    account !== undefined &&
    account.status === 'connected' &&
    account.id === file.connectedAccountId &&
    account.userId === file.userId
  )
}

function renditionMatches(file: SourceFile, job: Job): boolean {
  return renditionKind(file) === job.kind && renditionVersion(file) === job.version
}

function sizeWithinLimit(file: SourceFile, kind: Job['kind']): boolean {
  return file.sizeBytes > EMPTY_SOURCE_BYTES && file.sizeBytes <= BigInt(maxInputBytes(kind))
}

export function current(file: SourceFile | null, job: Job): file is SourceFile {
  return (
    file !== null &&
    belongsToJob(file, job) &&
    accountMatches(file) &&
    renditionMatches(file, job) &&
    sizeWithinLimit(file, job.kind)
  )
}

// WHY: Reject symlinks and special files and bound both bytes and file count.
// WHY: The periodic watchdog is cooperative, not a substitute for a disk quota.
export async function treeBytes(dir: string, limit: number): Promise<number> {
  let bytes = 0
  let seen = 0
  const pending = [dir]
  for (let base = pending.pop(); base !== undefined; base = pending.pop()) {
    for (const entry of await readdir(base, { withFileTypes: true })) {
      if (++seen > MAX_JOB_FILES) throw new Error('too many job files')
      const name = path.join(base, entry.name)
      const info = await lstat(name)
      if (info.isDirectory()) pending.push(name)
      else if (info.isFile()) bytes += info.size
      else throw new Error('invalid job file')
      if (bytes > limit) throw new Error('job size exceeded')
    }
  }
  return bytes
}

export async function flushTree(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name)
    if (entry.isDirectory()) await flushTree(target)
    else if (entry.isFile()) {
      const handle = await open(target, 'r')
      try {
        await handle.sync()
      } finally {
        await handle.close()
      }
    } else throw new Error('invalid artifact file')
  }
  await syncDirectory(dir)
}

function relativeOutput(output: string, value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error('invalid output path')
  const relative = path.relative(output, path.resolve(output, value)).split(path.sep).join('/')
  if (!relative || relative.startsWith('../') || relative === '..')
    throw new Error('output path escaped staging')
  return relative
}

export function relativeOutputs(output: string, result: Rendered): OutputNames {
  const mapped: OutputNames = {}
  const image = relativeOutput(output, result.image)
  if (image !== undefined) mapped.image = image
  const poster = relativeOutput(output, result.poster)
  if (poster !== undefined) mapped.poster = poster
  const storyboard = relativeOutput(output, result.storyboard)
  if (storyboard !== undefined) mapped.storyboard = storyboard
  const hls = relativeOutput(output, result.hls)
  if (hls !== undefined) mapped.hls = hls
  const remux = relativeOutput(output, result.remux)
  if (remux !== undefined) mapped.remux = remux
  if (result.playback) mapped.playback = result.playback
  return mapped
}
