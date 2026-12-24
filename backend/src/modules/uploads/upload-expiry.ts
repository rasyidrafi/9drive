import { prisma } from '../../config/prisma.js'
import { abortS3Multipart } from './s3-multipart.js'

// Browser checkpoints expire after one day. Keep a grace period for slow
// connections. Abort checks its own lease again before contacting storage.
const expiryMs = 48 * 60 * 60 * 1000
const intervalMs = 15 * 60 * 1000
let sweeping = false
let after: string | undefined

export async function sweepExpiredUploads() {
  if (sweeping) return
  sweeping = true
  try {
    const candidates = await prisma.uploadSession.findMany({
      where: {
        status: { in: ['s3_multipart', 's3_busy'] },
        s3UpdatedAt: { lt: new Date(Date.now() - expiryMs) },
        ...(after ? { id: { gt: after } } : {}),
      },
      orderBy: { id: 'asc' }, take: 25,
    })
    // Continue past unreachable accounts so they cannot starve later rows.
    after = candidates.length === 25 ? candidates[24].id : undefined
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

export function startExpirySweep() {
  const timer = setInterval(sweepExpiredUploads, intervalMs)
  timer.unref()
  return timer
}
