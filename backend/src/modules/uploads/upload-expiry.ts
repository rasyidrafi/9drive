import { prisma } from '../../config/prisma.js'
import { abortS3Multipart } from './s3-multipart.js'
import { requestUploadCancellation } from './upload-cancellation.js'
import { UPLOAD_LEASE_MS } from './upload-state.js'

// WHY: Expiry allows a second day beyond the browser checkpoint lifetime.
const expiryMs = 172_800_000
const intervalMs = 900_000
const cancelIntervalMs = 30_000
const sweepBatchSize = 25
let sweeping = false
let after: string | undefined
let cancelSweeping = false
let cancelAfter: string | undefined

export async function sweepExpiredUploads() {
  if (sweeping) return
  sweeping = true
  try {
    const candidates = await prisma.uploadSession.findMany({
      where: {
        status: { in: ['s3_multipart', 's3_busy'] },
        s3UpdatedAt: { lt: new Date(Date.now() - expiryMs) },
        ...cursorFilter(after),
      },
      orderBy: { id: 'asc' }, take: sweepBatchSize,
    })
    after = nextCursor(candidates)
    let failures = 0
    for (const session of candidates) {
      try { await abortS3Multipart(session) } catch { failures++ }
    }
    if (failures) console.warn(JSON.stringify({ event: 'multipart_expiry_failed', failures }))
  } catch {
    console.warn(JSON.stringify({ event: 'multipart_expiry_unavailable' }))
  } finally {
    sweeping = false
  }
}

function cursorFilter(cursor: string | undefined) {
  return cursor !== undefined && cursor !== '' ? { id: { gt: cursor } } : {}
}

// WHY: Advance past unreachable accounts so they cannot starve later rows.
function nextCursor(candidates: readonly { id: string }[]) {
  return candidates.length === sweepBatchSize ? candidates.at(-1)?.id : undefined
}

export async function sweepPendingCancellations() {
  if (cancelSweeping) return
  cancelSweeping = true
  try {
    const candidates = await prisma.uploadSession.findMany({
      where: {
        cancelRequestedAt: { not: null },
        OR: [
          { status: { in: ['google_busy', 's3_busy', 's3_sending'] }, s3UpdatedAt: { lt: new Date(Date.now() - UPLOAD_LEASE_MS) } },
          { status: { in: ['uploading', 's3_ready', 's3_multipart'] }, OR: [{ s3UpdatedAt: null }, { s3UpdatedAt: { lt: new Date(Date.now() - cancelIntervalMs) } }] },
        ],
        ...cursorFilter(cancelAfter),
      },
      orderBy: { id: 'asc' }, take: sweepBatchSize,
    })
    cancelAfter = nextCursor(candidates)
    let failures = 0
    for (const session of candidates) {
      try {
        if ((await requestUploadCancellation(session)).status === 'pending') failures++
      } catch { failures++ }
    }
    if (failures) console.warn(JSON.stringify({ event: 'upload_cancel_pending', failures }))
  } catch {
    console.warn(JSON.stringify({ event: 'upload_cancel_sweep_unavailable' }))
  } finally {
    cancelSweeping = false
  }
}

export function startExpirySweep() {
  let nextExpiry = Date.now() + intervalMs
  const timer = setInterval(() => {
    void sweepPendingCancellations()
    if (Date.now() >= nextExpiry) {
      nextExpiry = Date.now() + intervalMs
      void sweepExpiredUploads()
    }
  }, cancelIntervalMs)
  timer.unref()
  return timer
}
