import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { isArtifactSegment, MAX_ARTIFACT_PATH_DEPTH } from './artifact-name.js'
import { playbackIndex } from './playback-index.js'
import type { Job, Manifest } from './queue.js'

const MAX_ARTIFACT_NAME_LENGTH = 240
export const renditionVersionPattern = /^[a-f0-9]{64}$/

export async function readJson(target: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(target, 'utf8')) as unknown
  } catch {
    return undefined
  }
}

function hasJobIdentity(value: Partial<Job>): boolean {
  return (
    typeof value.version === 'string' &&
    renditionVersionPattern.test(value.version) &&
    typeof value.fileId === 'string' &&
    typeof value.userId === 'string' &&
    (value.kind === 'image' || value.kind === 'video') &&
    Number.isSafeInteger(value.slot) &&
    (value.slot as number) >= 0 &&
    typeof value.slotToken === 'string'
  )
}

function hasJobState(value: Partial<Job>): boolean {
  return (
    Number.isFinite(value.createdAt) &&
    Number.isFinite(value.updatedAt) &&
    Number.isFinite(value.availableAt) &&
    Number.isSafeInteger(value.attempts) &&
    ['queued', 'running', 'failed'].includes(value.status ?? '')
  )
}

export async function loadJob(dir: string): Promise<Job | undefined> {
  const value = (await readJson(path.join(dir, 'job.json'))) as Partial<Job> | undefined
  return value && hasJobIdentity(value) && hasJobState(value) ? (value as Job) : undefined
}

function safeRelative(name: unknown): name is string {
  if (typeof name !== 'string' || name.length > MAX_ARTIFACT_NAME_LENGTH || path.isAbsolute(name))
    return false
  const parts = name.split('/')
  return parts.length <= MAX_ARTIFACT_PATH_DEPTH && parts.every(isArtifactSegment)
}

async function isLocalArtifact(
  directory: string,
  { name, root }: { name: string; root: string },
): Promise<boolean> {
  try {
    const target = path.join(directory, name)
    const info = await lstat(target)
    const resolved = await realpath(target)
    return info.isFile() && info.size !== 0 && resolved.startsWith(root + path.sep)
  } catch {
    return false
  }
}

async function hasValidArtifacts(directory: string, manifest: Partial<Manifest>): Promise<boolean> {
  let root: string
  try {
    root = await realpath(directory)
  } catch {
    return false
  }
  const { image, poster, storyboard, hls, remux } = manifest
  let count = 0
  for (const name of [image, poster, storyboard, hls, remux]) {
    if (name === undefined) continue
    if (!safeRelative(name) || !(await isLocalArtifact(directory, { name, root }))) return false
    count++
  }
  return manifest.state !== 'ready' || count > 0
}

function validPlaybackMetadata({ safeOriginal, playback }: { safeOriginal?: unknown; playback?: unknown }): boolean {
  return (safeOriginal === undefined || safeOriginal === true) && playbackIndex.optional().safeParse(playback).success
}

// WHY: Check names and actual files so corruption cannot expose paths outside a private artifact directory.
export async function readManifest(
  directory: string,
  version: string,
): Promise<Manifest | undefined> {
  const manifest = (await readJson(path.join(directory, '.manifest.json'))) as
    | Partial<Manifest>
    | undefined
  if (
    !manifest ||
    manifest.version !== version ||
    !['ready', 'original'].includes(manifest.state ?? '') ||
    !Number.isSafeInteger(manifest.bytes) ||
    (manifest.bytes as number) < 0 ||
    !Number.isFinite(manifest.publishedAt) ||
    !validPlaybackMetadata(manifest)
  )
    return undefined
  return (await hasValidArtifacts(directory, manifest)) ? (manifest as Manifest) : undefined
}
