import path from 'node:path'
import type { File, PrismaClient } from '@prisma/client'
import { mediaConfig } from '../../config/media.js'
import { imageFormats } from '../media/profile.js'
import {
  artifactDirectory,
  enqueueRendition,
  maxInputBytes,
  readJson,
  readManifest,
  renditionVersion,
  setting,
  writeJsonAtomic,
} from './queue.js'

type Checkpoint = { cursor: string | null; nextScanAt: number }
const MINUTE_MS = 60_000
const DAY_MS = 86_400_000
const MAX_RESCAN_DAYS = 30

async function readCheckpoint(checkpointFile: string): Promise<Checkpoint> {
  const saved = (await readJson(checkpointFile)) as Partial<Checkpoint> | undefined
  return {
    cursor: typeof saved?.cursor === 'string' && saved.cursor !== '' ? saved.cursor : null,
    nextScanAt: typeof saved?.nextScanAt === 'number' ? saved.nextScanAt : 0,
  }
}

async function isCheckpointable(file: File) {
  const result = await enqueueRendition(file, true)
  if (result.state !== 'original') return true
  // WHY: 'original' without a durable marker can mean queue saturation or an unavailable cache.
  const manifest = await readManifest(artifactDirectory(file), renditionVersion(file))
  return manifest?.state === 'original'
}

// DESIGN: One opt-in, low-priority page with a durable, replay-safe checkpoint.
export async function runImageBackfillBatch(root: string, prisma: PrismaClient): Promise<void> {
  if (!mediaConfig.backfill) return
  const checkpointFile = path.join(root, 'image-backfill.json')
  const { cursor, nextScanAt } = await readCheckpoint(checkpointFile)
  if (nextScanAt > Date.now()) return
  const batch = setting('RENDITION_BACKFILL_BATCH', { fallback: 25, min: 1, max: 200 })
  const files = await prisma.file.findMany({
    where: {
      status: 'active',
      deletedAt: null,
      mimeType: { in: [...imageFormats] },
      sizeBytes: { gt: 0n, lte: BigInt(maxInputBytes('image')) },
      connectedAccount: { status: 'connected' },
      ...(cursor !== null ? { id: { gt: cursor } } : {}),
    },
    orderBy: { id: 'asc' },
    take: batch,
  })
  for (const file of files) {
    if (!(await isCheckpointable(file))) return
    await writeJsonAtomic(checkpointFile, { cursor: file.id, nextScanAt: 0 } satisfies Checkpoint)
  }
  if (files.length < batch) {
    const rescan = setting('RENDITION_BACKFILL_RESCAN_MS', {
      fallback: DAY_MS,
      min: MINUTE_MS,
      max: MAX_RESCAN_DAYS * DAY_MS,
    })
    await writeJsonAtomic(checkpointFile, {
      cursor: null,
      nextScanAt: Date.now() + rescan,
    } satisfies Checkpoint)
  }
}
