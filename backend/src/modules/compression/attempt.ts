export const release = { leaseExpiresAt: null, leaseHash: null }
export function attemptTiming(requeue: boolean) {
  const now = new Date()
  return requeue
    ? { queuedAt: now, startedAt: null, processingFinishedAt: null, completedAt: null }
    : { completedAt: now }
}
export const resetAttempt = { objectId: null, outputEtag: null, outputModifiedAt: null, outputVerifyAfter: null, sourceEtag: null, outputBytes: null, outputMime: null,
  progressPercent: null, etaAt: null,
  partialFrames: null, workerProof: null, normalized: false, validationLeaseHash: null, validationLeaseExpiresAt: null, validationAttempts: 0,
  sha256: null, expiresAt: null, previewHash: null, previewSession: null, previewUntil: null, workerId: null, ...release }
