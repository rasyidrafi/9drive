import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, readFile, realpath, rename, rm, stat, lstat, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { File } from '@prisma/client'
import { imageFormats, videoFormats } from '../media/profile.js'
import { sourceVersion } from '../media/version.js'

// Bump when the output profiles or their interpretation change. This is
// deliberately independent of the thumbnail profile.
export const renditionProfileVersion = 'preview-1'
export type RenditionKind = 'image' | 'video'
export type Rendition = { state: 'pending' | 'ready' | 'original' | 'failed'; image?: string; poster?: string; storyboard?: string; hls?: string; remux?: string }
export type OutputNames = Pick<Rendition, 'image' | 'poster' | 'storyboard' | 'hls' | 'remux'>
export type Manifest = OutputNames & {
  version: string; state: 'ready' | 'original'; bytes: number; publishedAt: number
  account: string; queueMs: number; renderMs: number
}
export type Job = {
  version: string; fileId: string; userId: string; kind: RenditionKind
  slot: number; slotToken: string; createdAt: number; attempts: number
  availableAt: number; status: 'queued' | 'running' | 'failed'; updatedAt: number
}

const imageTypes = new Set<string>(imageFormats)
// FFmpeg can remux or transcode more containers than the thumbnail worker.
const videoTypes = new Set<string>([...videoFormats, 'video/x-matroska', 'video/x-msvideo',
  'video/avi', 'video/mpeg', 'video/mp2t', 'video/ogg', 'video/x-flv', 'video/x-ms-wmv', 'video/x-m4v'])
const names = ['image', 'poster', 'storyboard', 'hls', 'remux'] as const
const hex = /^[a-f0-9]{64}$/

export function renditionKind(file: Pick<File, 'mimeType'>): RenditionKind | undefined {
  const mime = file.mimeType.toLowerCase()
  return imageTypes.has(mime) ? 'image' : videoTypes.has(mime) ? 'video' : undefined
}

export function renditionVersion(file: File): string {
  const video = renditionKind(file) === 'video'
    ? [process.env.RENDITION_TIERS || '480,720', process.env.RENDITION_STORYBOARD === 'true'] : null
  return createHash('sha256').update(JSON.stringify(['rendition', sourceVersion(file), renditionProfileVersion, video])).digest('hex')
}

export function renditionRoot(): string | undefined {
  const configured = process.env.RENDITION_ROOT?.trim()
  return configured ? path.resolve(configured) : undefined
}

// Values are bounded and parsed lazily: importing the API is safe when this
// optional feature is disabled, even without worker configuration.
export function setting(name: string, fallback: number, min: number, max: number): number {
  const value = process.env[name]
  if (!value || !/^\d+$/.test(value)) return fallback
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback
}

export function maxInputBytes(kind: RenditionKind): number {
  // Staging streams to disk. The compression module's in-memory limit does
  // not apply here. Keep the image bound aligned with the Sharp renderer.
  return kind === 'image'
    ? setting('RENDITION_IMAGE_MAX_INPUT_BYTES', 64 * 1024 ** 2, 1, 64 * 1024 ** 2)
    : setting('RENDITION_VIDEO_MAX_INPUT_BYTES', 10 * 1024 ** 3, 1, 1024 ** 4)
}

export function artifactDirectory(file: File): string {
  const root = renditionRoot()
  if (!root) throw new Error('RENDITION_ROOT is not configured')
  return path.join(root, 'artifacts', renditionVersion(file))
}

export function jobDirectory(root: string, kind: RenditionKind, version: string): string {
  if (!hex.test(version)) throw new Error('Invalid rendition version')
  return path.join(root, 'jobs', kind, version)
}

export async function ensureRoot(root: string): Promise<void> {
  await Promise.all(['artifacts', 'jobs/image', 'jobs/video', 'slots', 'scratch', 'trash', 'locks']
    .map(dir => mkdir(path.join(root, dir), { recursive: true, mode: 0o700 })))
  await Promise.all([syncDirectory(root), syncDirectory(path.join(root, 'jobs'))])
}

export async function syncDirectory(directory: string): Promise<void> {
  // Directory fsync is supported by the intended local Linux volumes. Some
  // filesystems do not support it; fail writes rather than claim durability.
  const handle = await open(directory, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

// A completed file becomes visible in one rename; flush data and directory
// metadata so accepted work survives a process or host crash on a durable FS.
export async function writeJsonAtomic(target: string, value: unknown): Promise<void> {
  const temp = `${target}.${randomUUID()}.tmp`
  const handle = await open(temp, 'wx', 0o600)
  try {
    await handle.writeFile(JSON.stringify(value))
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => {})
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
  await handle.close()
  try { await rename(temp, target); await syncDirectory(path.dirname(target)) } catch (error) { await rm(temp, { force: true }); throw error }
}

export async function readJson(target: string): Promise<unknown> {
  try { return JSON.parse(await readFile(target, 'utf8')) as unknown } catch { return undefined }
}

export async function loadJob(dir: string): Promise<Job | undefined> {
  const value = await readJson(path.join(dir, 'job.json')) as Partial<Job> | undefined
  if (!value || typeof value.version !== 'string' || !hex.test(value.version)
    || typeof value.fileId !== 'string' || typeof value.userId !== 'string'
    || (value.kind !== 'image' && value.kind !== 'video')
    || !Number.isSafeInteger(value.slot) || (value.slot as number) < 0 || typeof value.slotToken !== 'string'
    || !Number.isFinite(value.createdAt) || !Number.isFinite(value.updatedAt)
    || !Number.isFinite(value.availableAt) || !Number.isSafeInteger(value.attempts)
    || !['queued', 'running', 'failed'].includes(value.status ?? '')) return undefined
  return value as Job
}

function safeRelative(name: unknown): name is string {
  return typeof name === 'string' && name.length <= 240 && !path.isAbsolute(name)
    && name.split('/').length <= 4 && name.split('/').every(part => /^[a-zA-Z0-9_-]+(?:\.[a-z0-9]+)?$/.test(part))
}

// Validate both names and actual files. In particular, never serve paths or
// symlinks escaping a private artifact directory, even after disk corruption.
export async function readManifest(directory: string, version: string): Promise<Manifest | undefined> {
  const manifest = await readJson(path.join(directory, '.manifest.json')) as Partial<Manifest> | undefined
  if (!manifest || manifest.version !== version || !['ready', 'original'].includes(manifest.state ?? '')
    || !Number.isSafeInteger(manifest.bytes) || (manifest.bytes as number) < 0 || !Number.isFinite(manifest.publishedAt)) return undefined
  let root: string
  try { root = await realpath(directory) } catch { return undefined }
  let count = 0
  for (const name of names) {
    const value = manifest[name]
    if (value === undefined) continue
    if (!safeRelative(value)) return undefined
    try {
      const target = path.join(directory, value)
      const info = await lstat(target)
      const resolved = await realpath(target)
      if (!info.isFile() || info.size === 0 || !resolved.startsWith(root + path.sep)) return undefined
    } catch { return undefined }
    count++
  }
  if (manifest.state === 'ready' && !count) return undefined
  return manifest as Manifest
}

export async function touchArtifact(directory: string): Promise<void> {
  const now = new Date()
  await utimes(directory, now, now).catch(() => {})
}

/** Relative artifact names, not filesystem paths. The caller must authorize first. */
export async function requestRendition(file: File): Promise<Rendition> {
  return enqueueRendition(file, false)
}

/** Backfill shares the same identity, but may only occupy reserved low-priority slots. */
export async function enqueueRendition(file: File, backfill: boolean): Promise<Rendition> {
  const root = renditionRoot()
  const kind = renditionKind(file)
  if (!root || !kind || file.status !== 'active' || file.deletedAt != null
    || file.sizeBytes <= 0n || file.sizeBytes > BigInt(maxInputBytes(kind))) return { state: 'original' }
  const version = renditionVersion(file)
  const artifact = path.join(root, 'artifacts', version)
  const dir = jobDirectory(root, kind, version)
  try {
    const result = await readManifest(artifact, version)
    if (result) {
      await touchArtifact(artifact)
      return {
        state: result.state, image: result.image, poster: result.poster, storyboard: result.storyboard, hls: result.hls, remux: result.remux,
      }
    }
    await ensureRoot(root)
    try {
      await mkdir(dir, { mode: 0o700 })
      await syncDirectory(path.dirname(dir))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (!backfill) await writeFile(path.join(dir, 'foreground'), '', { flag: 'a', mode: 0o600 }).catch(() => {})
      const job = await loadJob(dir)
      return { state: job?.status === 'failed' ? 'failed' : 'pending' }
    }
    // The previous worker may have published between our first lookup and
    // mkdir. Rechecking prevents an unnecessary duplicate job.
    const published = await readManifest(artifact, version)
    if (published) {
      await rm(dir, { recursive: true, force: true })
      await touchArtifact(artifact)
      return {
        state: published.state, image: published.image, poster: published.poster, storyboard: published.storyboard, hls: published.hls, remux: published.remux,
      }
    }
    const token = randomUUID()
    const capacity = setting('RENDITION_MAX_JOBS', 256, 4, 4096)
    // Reserve 3/4 of capacity for interactive requests. Atomic exclusive
    // slot files enforce the bound across API processes and both workers.
    const candidates = Array.from({ length: backfill ? Math.max(1, Math.floor(capacity / 4)) : capacity }, (_, i) => backfill ? i : capacity - 1 - i)
    let slot: number | undefined
    try {
      for (const index of candidates) {
        const slotPath = path.join(root, 'slots', String(index))
        let handle
        try { handle = await open(slotPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600) }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue; throw error }
        slot = index
        try { await handle.writeFile(JSON.stringify({ kind, version, token })); await handle.sync() } finally { await handle.close() }
        await syncDirectory(path.dirname(slotPath))
        break
      }
      if (slot === undefined) { await rm(dir, { recursive: true, force: true }); return { state: 'original' } }
      const now = Date.now()
      const job: Job = { kind, version, fileId: file.id, userId: file.userId, slot, slotToken: token, createdAt: now, updatedAt: now, availableAt: now, attempts: 0, status: 'queued' }
      await writeJsonAtomic(path.join(dir, 'job.json'), job)
      if (!backfill) await writeFile(path.join(dir, 'foreground'), '', { flag: 'a', mode: 0o600 }).catch(() => {})
      return { state: 'pending' }
    } catch (error) {
      if (slot !== undefined) await releaseSlot(root, slot, token)
      await rm(dir, { recursive: true, force: true }).catch(() => {})
      throw error
    }
  } catch {
    // A missing/broken cache must not take down original delivery.
    return { state: 'original' }
  }
}

export async function releaseSlot(root: string, slot: number, token: string): Promise<void> {
  const target = path.join(root, 'slots', String(slot))
  const value = await readJson(target) as { token?: unknown } | undefined
  if (value?.token === token) {
    await rm(target, { force: true }).catch(() => {})
    await syncDirectory(path.dirname(target)).catch(() => {})
  }
}

export async function directoryAgeMs(target: string): Promise<number> {
  try { return Math.max(0, Date.now() - (await stat(target)).mtimeMs) } catch { return 0 }
}
