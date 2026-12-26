import { boundedSetting, mediaConfig } from '../../config/media.js'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { File } from '@prisma/client'
import { imageFormats, videoFormats } from '../media/profile.js'
import { sourceVersion } from '../media/version.js'
import { loadJob, readJson, readManifest, renditionVersionPattern } from './queue-records.js'

export { loadJob, readJson, readManifest }

// WHY: Bump when the output profiles or their interpretation change. This is
// WHY: deliberately independent of the thumbnail profile.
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
// WHY: FFmpeg can remux or transcode more containers than the thumbnail worker.
const videoTypes = new Set<string>([...videoFormats, 'video/x-matroska', 'video/x-msvideo',
  'video/avi', 'video/mpeg', 'video/mp2t', 'video/ogg', 'video/x-flv', 'video/x-ms-wmv', 'video/x-m4v'])
const DEFAULT_VIDEO_TIERS = '480,720'
const BACKFILL_CAPACITY_DIVISOR = 4
const DEFAULT_JOB_CAPACITY = 256
const MAX_JOB_CAPACITY = 4096
const PRIVATE_FILE_MODE = 0o600
const IMAGE_INPUT_LIMIT_BYTES = 67_108_864
const DEFAULT_VIDEO_INPUT_LIMIT_BYTES = 10_737_418_240
const MAX_VIDEO_INPUT_LIMIT_BYTES = 1_099_511_627_776
const EMPTY_FILE_BYTES = 0n

export function renditionKind(file: Pick<File, 'mimeType'>): RenditionKind | undefined {
  const mime = file.mimeType.toLowerCase()
  return imageTypes.has(mime) ? 'image' : videoTypes.has(mime) ? 'video' : undefined
}

const animatedImageTypes = new Set(['image/gif', 'image/webp'])

export type ManualFrameKind = 'video' | 'animated-image'

function isAnimatedImageMime(mimeType: string): boolean {
  return animatedImageTypes.has(mimeType.toLowerCase())
}

// DESIGN: Frame selection follows the rendition kind, not a bare prefix check.
export function manualFrameKind(file: Pick<File, 'mimeType'>): ManualFrameKind | undefined {
  if (renditionKind(file) === 'video') return 'video'
  return isAnimatedImageMime(file.mimeType) ? 'animated-image' : undefined
}

export function renditionVersion(file: File): string {
  const tiers = mediaConfig.tiers
  const video = renditionKind(file) === 'video'
    ? [tiers === '' ? DEFAULT_VIDEO_TIERS : tiers ?? DEFAULT_VIDEO_TIERS, mediaConfig.storyboard] : null
  return createHash('sha256').update(JSON.stringify(['rendition', sourceVersion(file), renditionProfileVersion, video])).digest('hex')
}

export function renditionRoot(): string | undefined {
  const configured = mediaConfig.renditionRoot
  return configured === undefined || configured === '' ? undefined : path.resolve(configured)
}

// WHY: Values are bounded and parsed lazily: importing the API is safe when this
// WHY: optional feature is disabled, even without worker configuration.
export function setting(name: string, bounds: { fallback: number; min: number; max: number }): number {
  return boundedSetting(name, bounds)
}

export function maxInputBytes(kind: RenditionKind): number {
  // WHY: Staging streams to disk. The compression module's in-memory limit does
  // WHY: Keep the image bound aligned with the Sharp renderer.
  return kind === 'image'
    ? setting('RENDITION_IMAGE_MAX_INPUT_BYTES', { fallback: IMAGE_INPUT_LIMIT_BYTES, min: 1, max: IMAGE_INPUT_LIMIT_BYTES })
    : setting('RENDITION_VIDEO_MAX_INPUT_BYTES', { fallback: DEFAULT_VIDEO_INPUT_LIMIT_BYTES, min: 1, max: MAX_VIDEO_INPUT_LIMIT_BYTES })
}

export function artifactDirectory(file: File): string {
  const root = renditionRoot()
  if (root === undefined) throw new Error('RENDITION_ROOT is not configured')
  return path.join(root, 'artifacts', renditionVersion(file))
}

export function jobDirectory(root: string, { kind, version }: { kind: RenditionKind; version: string }): string {
  if (!renditionVersionPattern.test(version)) throw new Error('Invalid rendition version')
  return path.join(root, 'jobs', kind, version)
}

export async function ensureRoot(root: string): Promise<void> {
  await Promise.all(['artifacts', 'jobs/image', 'jobs/video', 'slots', 'scratch', 'trash', 'locks']
    .map(dir => mkdir(path.join(root, dir), { recursive: true, mode: privateDirectoryMode })))
  await Promise.all([syncDirectory(root), syncDirectory(path.join(root, 'jobs'))])
}

export async function syncDirectory(directory: string): Promise<void> {
  // WHY: Directory fsync is supported by the intended local Linux volumes. Some
  // WHY: On unsupported filesystems, fail writes rather than claim durability.
  const handle = await open(directory, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

// WHY: A completed file becomes visible in one rename; flush data and directory
// WHY: metadata so accepted work survives a process or host crash on a durable FS.
export async function writeJsonAtomic(target: string, value: unknown): Promise<void> {
  const temp = `${target}.${randomUUID()}.tmp`
  const handle = await open(temp, 'wx', PRIVATE_FILE_MODE)
  try {
    await handle.writeFile(JSON.stringify(value))
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => undefined)
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
  await handle.close()
  try { await rename(temp, target); await syncDirectory(path.dirname(target)) } catch (error) { await rm(temp, { force: true }); throw error }
}

export async function touchArtifact(directory: string): Promise<void> {
  const now = new Date()
  await utimes(directory, now, now).catch(() => undefined)
}

// DESIGN: Relative artifact names, not filesystem paths. The caller must authorize first.
export async function requestRendition(file: File): Promise<Rendition> {
  return await enqueueRendition(file, false)
}

type JobPlacement = { root: string; dir: string; kind: RenditionKind; version: string; backfill: boolean }
type Reservation = { token: string; slot?: number }

const foreground = 'foreground'
const jobRecord = 'job.json'
const privateDirectoryMode = 0o700

function isExistingPath(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'EEXIST'
}

async function markForeground({ dir, backfill }: JobPlacement): Promise<void> {
  if (!backfill) await writeFile(path.join(dir, foreground), '', { flag: 'a', mode: PRIVATE_FILE_MODE }).catch(() => undefined)
}

async function createJobDirectory(dir: string): Promise<boolean> {
  try {
    await mkdir(dir, { mode: privateDirectoryMode })
    await syncDirectory(path.dirname(dir))
    return true
  } catch (error) {
    if (isExistingPath(error)) return false
    throw error
  }
}

async function claimSlot(placement: JobPlacement, reservation: Reservation): Promise<void> {
  const { root, kind, version, backfill } = placement
  const capacity = setting('RENDITION_MAX_JOBS', { fallback: DEFAULT_JOB_CAPACITY, min: BACKFILL_CAPACITY_DIVISOR, max: MAX_JOB_CAPACITY })
  // WHY: Atomic slot files enforce the global bound; reserve 3/4 for interactive requests.
  const slotCount = backfill ? Math.max(1, Math.floor(capacity / BACKFILL_CAPACITY_DIVISOR)) : capacity
  for (let index = 0; index < slotCount; index++) {
    const slot = backfill ? index : capacity - 1 - index
    const slotPath = path.join(root, 'slots', String(slot))
    let handle
    try { handle = await open(slotPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, PRIVATE_FILE_MODE) }
    catch (error) { if (isExistingPath(error)) continue; throw error }
    reservation.slot = slot
    try { await handle.writeFile(JSON.stringify({ kind, version, token: reservation.token })); await handle.sync() } finally { await handle.close() }
    await syncDirectory(path.dirname(slotPath))
    return
  }
}

async function publishJob(file: File, placement: JobPlacement): Promise<Rendition> {
  const { root, dir, kind, version } = placement
  const reservation: Reservation = { token: randomUUID() }
  try {
    await claimSlot(placement, reservation)
    const { slot, token } = reservation
    if (slot === undefined) { await rm(dir, { recursive: true, force: true }); return { state: 'original' } }
    const now = Date.now()
    const job: Job = { kind, version, fileId: file.id, userId: file.userId, slot, slotToken: token, createdAt: now, updatedAt: now, availableAt: now, attempts: 0, status: 'queued' }
    await writeJsonAtomic(path.join(dir, jobRecord), job)
    await markForeground(placement)
    return { state: 'pending' }
  } catch (error) {
    if (reservation.slot !== undefined) await releaseSlot(root, { slot: reservation.slot, token: reservation.token })
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

function manifestRendition({ state, image, poster, storyboard, hls, remux }: Manifest): Rendition {
  return { state, image, poster, storyboard, hls, remux }
}

async function getOrQueue(file: File, placement: JobPlacement): Promise<Rendition> {
  const { root, dir, version } = placement
  const artifact = path.join(root, 'artifacts', version)
  const result = await readManifest(artifact, version)
  if (result) {
    await touchArtifact(artifact)
    return manifestRendition(result)
  }
  await ensureRoot(root)
  if (!await createJobDirectory(dir)) {
    await markForeground(placement)
    const job = await loadJob(dir)
    return { state: job?.status === 'failed' ? 'failed' : 'pending' }
  }
  // WHY: A worker may publish between the initial lookup and mkdir. Do not queue a duplicate.
  const published = await readManifest(artifact, version)
  if (published) {
    await rm(dir, { recursive: true, force: true })
    await touchArtifact(artifact)
    return manifestRendition(published)
  }
  return await publishJob(file, placement)
}

// DESIGN: Backfill shares job identity but may only occupy low-priority slots.
export async function enqueueRendition(file: File, backfill: boolean): Promise<Rendition> {
  const root = renditionRoot()
  const kind = renditionKind(file)
  if (root === undefined || !kind || file.status !== 'active' || file.deletedAt != null ||
      file.sizeBytes <= EMPTY_FILE_BYTES || file.sizeBytes > BigInt(maxInputBytes(kind))) return { state: 'original' }
  const version = renditionVersion(file)
  const dir = jobDirectory(root, { kind, version })
  try {
    return await getOrQueue(file, { root, dir, kind, version, backfill })
  } catch {
    // WHY: A missing/broken cache must not take down original delivery.
    return { state: 'original' }
  }
}

export async function releaseSlot(root: string, { slot, token }: { slot: number; token: string }): Promise<void> {
  const target = path.join(root, 'slots', String(slot))
  const value = await readJson(target) as { token?: unknown } | undefined
  if (value?.token === token) {
    await rm(target, { force: true }).catch(() => undefined)
    await syncDirectory(path.dirname(target)).catch(() => undefined)
  }
}

export async function directoryAgeMs(target: string): Promise<number> {
  try { return Math.max(0, Date.now() - (await stat(target)).mtimeMs) } catch { return 0 }
}
