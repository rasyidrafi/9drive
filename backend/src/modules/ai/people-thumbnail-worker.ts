import { prisma } from '../../config/prisma.js'
import type { PeopleConfig } from './people/config.js'
import { authorizedThumbnailSource } from './people-thumbnail-access.js'
import { peopleThumbnailCache } from './people-thumbnail-cache.js'

const BATCH_SIZE = 4
const BATCH_PAUSE_MS = 250
const RETRY_SWEEP_MS = 60_000

export async function prepareThumbnails(config: PeopleConfig, after: string) {
  const faces = await prisma.aiPeopleFace.findMany({
    where: {
      id: { gt: after }, thumbnail: null,
      source: { available: true, scope: {
        ownerProfile: { disposition: { not: 'erasing' } },
        owner: { enabled: true, user: { role: 'admin', status: 'active', aiVectorPolicy: { face: true } } },
      } },
    },
    orderBy: { id: 'asc' }, take: BATCH_SIZE, select: { id: true, userId: true },
  })
  // WHY: Adjacent IDs share a result prefix, allowing group photos to share one source decode.
  const results = await Promise.allSettled(faces.map(async ({ id, userId }) => {
    const source = await authorizedThumbnailSource(config, { id, userId })
    await peopleThumbnailCache.get({ userId, faceId: id, fileId: source.fileId }, { ...source, background: true })
  }))
  return {
    after: faces.at(-1)?.id ?? after,
    full: faces.length === BATCH_SIZE,
    failed: results.some(result => result.status === 'rejected'),
  }
}

export function startThumbnailWorker(config: PeopleConfig) {
  let after = ''
  let sweepAt = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let requested = false
  async function tick() {
    running = true
    let delay = config.intervalMs
    try {
      if (Date.now() >= sweepAt) {
        after = ''
        sweepAt = Number.POSITIVE_INFINITY
      }
      const batch = await prepareThumbnails(config, after)
      after = batch.after
      if (batch.failed) console.warn('{"event":"ai_people_thumbnail_batch_incomplete"}')
      if (batch.full) delay = BATCH_PAUSE_MS
      else sweepAt = Math.min(sweepAt, Date.now() + RETRY_SWEEP_MS)
    } catch { console.warn('{"event":"ai_people_thumbnail_worker_unavailable"}') }
    running = false
    if (requested) {
      requested = false
      after = ''
      sweepAt = Number.POSITIVE_INFINITY
      delay = 0
    }
    timer = setTimeout(() => { void tick() }, delay)
    timer.unref()
  }
  void tick()
  return () => {
    if (running) {
      requested = true
      return
    }
    clearTimeout(timer)
    after = ''
    sweepAt = Number.POSITIVE_INFINITY
    timer = setTimeout(() => { void tick() }, 0)
    timer.unref()
  }
}
