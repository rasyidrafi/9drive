import { prisma } from '../../config/prisma.js'
import type { PeopleConfig } from './people/config.js'
import { peopleThumbnailCache } from './people-thumbnail-cache.js'
import {
  deferThumbnailHint,
  hasThumbnailHints,
  nextThumbnailHintAt,
  registerThumbnailHintWake,
  takeThumbnailHints,
} from './people-thumbnail-hints.js'
import {
  recordThumbnailFailure,
  recordThumbnailSuccess,
  thumbnailRetryAt,
} from './people-thumbnail-retry.js'

const BATCH_SIZE = 4
const SOURCE_PAGE = 16
const BATCH_PAUSE_MS = 250
const RETRY_SWEEP_MS = 60_000
const WORKER_TURNS = 3

async function generate(faces: { id: string; userId: string }[]) {
  const results = await Promise.all(
    faces.map(async ({ id, userId }) => {
      const retryAt = thumbnailRetryAt(userId, id)
      if (retryAt !== undefined && retryAt > Date.now())
        return { id, userId, retryAt, failed: false }
      try {
        await peopleThumbnailCache.getForFace({ userId, faceId: id, background: true })
        recordThumbnailSuccess(userId, id)
        return { id, userId, failed: false }
      } catch {
        return { id, userId, retryAt: recordThumbnailFailure({ userId, faceId: id }), failed: true }
      }
    }),
  )
  return {
    failed: results.some((result) => result.failed),
    retrying: results.flatMap((result) => (result.retryAt === undefined ? [] : [result])),
  }
}

export async function prepareThumbnails(_config: PeopleConfig, after: string) {
  const page = await prisma.aiPeopleFace.findMany({
    where: {
      id: { gt: after },
      ignored: false,
      thumbnail: null,
      source: {
        available: true,
        scope: {
          ownerProfile: { disposition: { not: 'erasing' }, profile: { retiredAt: null } },
          owner: {
            enabled: true,
            user: { role: 'admin', status: 'active', aiVectorPolicy: { face: true } },
          },
        },
      },
    },
    orderBy: { id: 'asc' },
    take: SOURCE_PAGE,
    select: { id: true, userId: true, resultId: true },
  })
  // WHY: Adjacent IDs share a result prefix, allowing group photos to share one source decode.
  const groups = new Set(page.slice(0, BATCH_SIZE).map(face => face.resultId))
  const boundary = page.findIndex(face => !groups.has(face.resultId))
  const faces = boundary < 0 ? page : page.slice(0, boundary)
  const { failed } = await generate(faces)
  return {
    after: faces.at(-1)?.id ?? after,
    full: faces.length >= BATCH_SIZE,
    failed,
  }
}

export async function prepareCoverThumbnails(_config: PeopleConfig, after: string) {
  const identities = await prisma.peopleIdentity.findMany({
    where: {
      id: { gt: after },
      hidden: false,
      coverId: { not: null },
      owner: {
        enabled: true,
        user: { role: 'admin', status: 'active', aiVectorPolicy: { face: true } },
      },
    },
    orderBy: { id: 'asc' },
    take: BATCH_SIZE,
    select: { id: true, userId: true, coverId: true },
  })
  const faces =
    identities.length === 0
      ? []
      : await prisma.aiPeopleFace.findMany({
          where: {
            thumbnail: null,
            OR: identities.flatMap((identity) =>
              identity.coverId === null
                ? []
                : [
                    {
                      id: identity.coverId,
                      userId: identity.userId,
                      ignored: false,
                      cluster: { identityId: identity.id },
                    },
                  ],
            ),
            source: {
              available: true,
              scope: {
                ownerProfile: { disposition: { not: 'erasing' }, profile: { retiredAt: null } },
                owner: {
                  enabled: true,
                  user: { role: 'admin', status: 'active', aiVectorPolicy: { face: true } },
                },
              },
            },
          },
          select: { id: true, userId: true },
        })
  const { failed } = await generate(faces)
  return {
    after: identities.at(-1)?.id ?? after,
    full: identities.length === BATCH_SIZE,
    failed,
  }
}

export async function prepareHintedThumbnails(_config: PeopleConfig) {
  const hints = takeThumbnailHints(BATCH_SIZE)
  if (hints.length === 0) return false
  let faces: { id: string; userId: string }[]
  try {
    faces = await prisma.aiPeopleFace.findMany({
      where: {
        OR: hints,
        ignored: false,
        thumbnail: null,
        source: {
          available: true,
          scope: {
            ownerProfile: { disposition: { not: 'erasing' }, profile: { retiredAt: null } },
            owner: {
              enabled: true,
              user: { role: 'admin', status: 'active', aiVectorPolicy: { face: true } },
            },
          },
        },
      },
      take: BATCH_SIZE,
      select: { id: true, userId: true },
    })
  } catch (error) {
    for (const hint of hints) {
      deferThumbnailHint({ userId: hint.userId, id: hint.id, retryAt: Date.now() + RETRY_SWEEP_MS })
    }
    throw error
  }
  const result = await generate(faces)
  for (const hint of result.retrying) {
    deferThumbnailHint({ userId: hint.userId, id: hint.id, retryAt: hint.retryAt })
  }
  return result.failed
}

export function startThumbnailWorker(config: PeopleConfig) {
  let after = ''
  let sweepAt = 0
  let coverAfter = ''
  let coverSweepAt = 0
  let turn = 2
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let requested = false
  let hintRequested = false
  function wakeSweeps() {
    if (sweepAt !== Number.POSITIVE_INFINITY) sweepAt = 0
    if (coverSweepAt !== Number.POSITIVE_INFINITY) coverSweepAt = 0
  }
  async function runCover() {
    if (coverSweepAt !== Number.POSITIVE_INFINITY) {
      coverAfter = ''
      coverSweepAt = Number.POSITIVE_INFINITY
    }
    const batch = await prepareCoverThumbnails(config, coverAfter)
    coverAfter = batch.after
    if (batch.failed) console.warn('{"event":"ai_people_thumbnail_batch_incomplete"}')
    if (!batch.full) coverSweepAt = Date.now() + RETRY_SWEEP_MS
  }
  async function runSweep() {
    if (Date.now() >= sweepAt) {
      after = ''
      sweepAt = Number.POSITIVE_INFINITY
    }
    const batch = await prepareThumbnails(config, after)
    after = batch.after
    if (batch.failed) console.warn('{"event":"ai_people_thumbnail_batch_incomplete"}')
    if (!batch.full) sweepAt = Math.min(sweepAt, Date.now() + RETRY_SWEEP_MS)
  }
  function hasPendingSweep() {
    return (
      sweepAt === Number.POSITIVE_INFINITY ||
      coverSweepAt === Number.POSITIVE_INFINITY ||
      Date.now() >= sweepAt ||
      Date.now() >= coverSweepAt
    )
  }
  async function runReady() {
    const coverReady = coverSweepAt === Number.POSITIVE_INFINITY || Date.now() >= coverSweepAt
    const sweepReady = sweepAt === Number.POSITIVE_INFINITY || Date.now() >= sweepAt
    const selected = [0, 1, 2]
      .map((offset) => (turn + offset) % WORKER_TURNS)
      .find(
        (index) =>
          (index === 0 && coverReady) ||
          (index === 1 && sweepReady) ||
          (index === 2 && hasThumbnailHints()),
      )
    if (selected !== undefined) turn = (selected + 1) % WORKER_TURNS
    if (selected === 0) await runCover()
    else if (selected === 1) await runSweep()
    else if (selected === 2 && (await prepareHintedThumbnails(config))) {
      console.warn('{"event":"ai_people_thumbnail_batch_incomplete"}')
    }
  }
  async function tick() {
    running = true
    let delay = config.intervalMs
    try {
      await runReady()
      if (hasPendingSweep() || hasThumbnailHints()) delay = BATCH_PAUSE_MS
    } catch {
      console.warn('{"event":"ai_people_thumbnail_worker_unavailable"}')
    }
    running = false
    if (requested) {
      requested = false
      wakeSweeps()
      delay = 0
    }
    if (hintRequested) {
      hintRequested = false
      delay = 0
    }
    const hintAt = nextThumbnailHintAt()
    if (hintAt !== undefined && hintAt > Date.now()) delay = Math.min(delay, hintAt - Date.now())
    timer = setTimeout(() => {
      void tick()
    }, delay)
    timer.unref()
  }
  registerThumbnailHintWake(() => {
    if (running) {
      hintRequested = true
      return
    }
    clearTimeout(timer)
    timer = setTimeout(() => {
      void tick()
    }, 0)
    timer.unref()
  })
  void tick()
  return () => {
    if (running) {
      requested = true
      return
    }
    clearTimeout(timer)
    wakeSweeps()
    timer = setTimeout(() => {
      void tick()
    }, 0)
    timer.unref()
  }
}
