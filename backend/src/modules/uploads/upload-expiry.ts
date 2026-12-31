import type { Prisma, UploadSession } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { abortS3Multipart } from './s3-multipart-completion.js'
import { snapshot } from './s3-multipart-state.js'
import { requestUploadCancellation } from './upload-cancellation.js'
import { UPLOAD_EXPIRY_MS, UPLOAD_LEASE_MS } from './upload-state.js'

const SWEEP_INTERVAL_MS = 30_000
const SWEEP_BUDGET_MS = 20_000
const CLEANUP_OPERATION_MS = 5_000
const PAGE_SIZE = 25
const MAX_PAGES_PER_SWEEP = 4
const CLEANUP_CONCURRENCY = 4

type SweepState = { running: boolean; after?: string }
type Cleanup = (session: UploadSession, signal: AbortSignal) => Promise<boolean>
const expirySweep: SweepState = { running: false }
const cancelSweep: SweepState = { running: false }

async function cleanPage(candidates: UploadSession[], { clean, budget }: { clean: Cleanup; budget: AbortSignal }) {
  let started = 0
  let failures = 0
  const workers = Array.from({ length: Math.min(candidates.length, CLEANUP_CONCURRENCY) }, async () => {
    while (!budget.aborted) {
      const session = candidates.at(started)
      if (!session) break
      started++
      const signal = AbortSignal.any([budget, AbortSignal.timeout(CLEANUP_OPERATION_MS)])
      try {
        if (!(await clean(session, signal))) failures++
      } catch {
        failures++
      }
    }
  })
  await Promise.all(workers)
  return { started, failures }
}

function advanceCursor(state: SweepState, { candidates, started }: { candidates: UploadSession[]; started: number }) {
  if (started === candidates.length && candidates.length < PAGE_SIZE) {
    state.after = undefined
    return false
  }
  // WHY: Continue after failed attempts but don't skip rows we never got time to start.
  if (started > 0) state.after = candidates.at(started - 1)?.id
  return true
}

async function sweep(state: SweepState, { where, clean, events, signal }: {
  where: Prisma.UploadSessionWhereInput
  clean: Cleanup
  events: { unavailable: string; failed: string }
  signal: AbortSignal | undefined
}) {
  if (state.running) return
  state.running = true
  const deadline = AbortSignal.timeout(SWEEP_BUDGET_MS)
  const budget = signal ? AbortSignal.any([deadline, signal]) : deadline
  let failures = 0
  try {
    for (let page = 0; page < MAX_PAGES_PER_SWEEP && !budget.aborted; page++) {
      const candidates = await prisma.uploadSession.findMany({
        where: { ...where, ...(state.after !== undefined && { id: { gt: state.after } }) },
        orderBy: { id: 'asc' },
        take: PAGE_SIZE,
      })
      const result = await cleanPage(candidates, { clean, budget })
      failures += result.failures
      if (!advanceCursor(state, { candidates, started: result.started })) break
    }
  } catch {
    console.warn(JSON.stringify({ event: events.unavailable }))
  } finally {
    state.running = false
    if (failures) console.warn(JSON.stringify({ event: events.failed, failures }))
  }
}

export async function sweepExpiredUploads(signal?: AbortSignal) {
  const now = Date.now()
  const expiry = new Date(now - UPLOAD_EXPIRY_MS)
  await sweep(expirySweep, {
    where: {
      cancelRequestedAt: null,
      OR: [
        { status: { in: ['s3_multipart', 's3_busy', 'canceled'] }, s3UpdatedAt: { lt: expiry } },
        // WHY: Create with no recorded upload ID cannot make progress. Wait out its lease, not the full inactivity window.
        {
          status: { in: ['s3_multipart', 's3_busy'] },
          s3UploadId: null,
          s3UpdatedAt: { lt: new Date(now - UPLOAD_LEASE_MS) },
        },
      ],
    },
    clean: async (session, signal) => {
      if (session.status === 'canceled') await prisma.uploadSession.deleteMany({ where: snapshot(session) })
      else await abortS3Multipart(session, signal)
      return true
    },
    events: { unavailable: 'multipart_expiry_unavailable', failed: 'multipart_expiry_failed' },
    signal,
  })
}

export async function sweepPendingCancellations(signal?: AbortSignal) {
  const now = Date.now()
  await sweep(cancelSweep, {
    where: {
      cancelRequestedAt: { not: null },
      OR: [
        { status: 's3_busy', s3UpdatedAt: { lt: new Date(now - UPLOAD_LEASE_MS) } },
        {
          status: 's3_multipart',
          OR: [{ s3UpdatedAt: null }, { s3UpdatedAt: { lt: new Date(now - SWEEP_INTERVAL_MS) } }],
        },
      ],
    },
    clean: async (session, signal) => (await requestUploadCancellation(session, signal)).status !== 'pending',
    events: { unavailable: 'upload_cancel_sweep_unavailable', failed: 'upload_cancel_pending' },
    signal,
  })
}

export function startExpirySweep() {
  const timer = setInterval(() => {
    void sweepPendingCancellations()
    void sweepExpiredUploads()
  }, SWEEP_INTERVAL_MS)
  timer.unref()
  return timer
}
