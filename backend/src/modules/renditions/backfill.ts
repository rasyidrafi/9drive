import path from 'node:path'
import type { PrismaClient } from '@prisma/client'
import { imageFormats } from '../media/profile.js'
import { artifactDirectory, enqueueRendition, maxInputBytes, readJson, readManifest, renditionVersion, setting, writeJsonAtomic } from './queue.js'

type Checkpoint = { cursor: string | null; nextScanAt: number }

/** One opt-in, low-priority page. The checkpoint is durable and replay-safe. */
export async function runImageBackfillBatch(root: string, prisma: PrismaClient): Promise<void> {
  if (process.env.RENDITION_IMAGE_BACKFILL !== 'true') return
  const checkpointFile = path.join(root, 'image-backfill.json')
  const saved = await readJson(checkpointFile) as Partial<Checkpoint> | undefined
  let cursor = typeof saved?.cursor === 'string' ? saved.cursor : null
  if (typeof saved?.nextScanAt === 'number' && saved.nextScanAt > Date.now()) return
  const batch = setting('RENDITION_BACKFILL_BATCH', 25, 1, 200)
  const files = await prisma.file.findMany({
    where: {
      status: 'active', deletedAt: null, mimeType: { in: [...imageFormats] },
      sizeBytes: { gt: 0n, lte: BigInt(maxInputBytes('image')) }, connectedAccount: { status: 'connected' },
      ...(cursor ? { id: { gt: cursor } } : {}),
    },
    orderBy: { id: 'asc' }, take: batch,
  })
  for (const file of files) {
    const result = await enqueueRendition(file, true)
    if (result.state === 'original') {
      // An original marker is a real completed result, but 'original' also
      // means queue full or cache unavailable. Do not silently skip work in
      // the latter case: retry this item on the next low-priority turn.
      const manifest = await readManifest(artifactDirectory(file), renditionVersion(file))
      if (!manifest || manifest.state !== 'original') return
    }
    cursor = file.id
    await writeJsonAtomic(checkpointFile, { cursor, nextScanAt: 0 } satisfies Checkpoint)
  }
  if (files.length < batch) {
    const rescan = setting('RENDITION_BACKFILL_RESCAN_MS', 24 * 60 * 60_000, 60_000, 30 * 24 * 60 * 60_000)
    await writeJsonAtomic(checkpointFile, { cursor: null, nextScanAt: Date.now() + rescan } satisfies Checkpoint)
  }
}
