import { runArchive } from './modules/archive/worker.js'
import { runVerification } from './modules/verification/direct-verification.js'
import { verificationSlots } from './modules/verification/lease-policy.js'
import { setTimeout as delay } from 'node:timers/promises'
import { remoteTransferClientConfig } from './config/remote-transfer-client.js'
import { cleanupDirectScratch } from './modules/workers/direct-scratch.js'

const archiveTimeoutMs = 1_800_000
const idleDelayMs = 2_000

const failureStages = new Map([
  ['Stored output did not match the verified output', 'readback'],
  ['Invalid verification response', 'ticket'],
  ['Invalid verification ticket', 'ticket'],
  ['Upload verification failed', 'verification'],
])

function failureStage(error: unknown) {
  return error instanceof Error ? failureStages.get(error.message) ?? 'unknown' : 'unknown'
}

async function processNext(signal: AbortSignal, operation: () => Promise<boolean>) {
  if (signal.aborted) return false
  try {
    return await operation()
  } catch (error) {
    if (!jobController.signal.aborted) console.error('Direct worker attempt failed', failureStage(error))
    return false
  }
}

async function runQueue(signal: AbortSignal, operations: Array<() => Promise<boolean>>) {
  while (!signal.aborted) {
    let worked = false
    for (const operation of operations) {
      if (await processNext(signal, operation)) worked = true
    }
    if (!worked) await delay(idleDelayMs, undefined, { signal }).catch(() => undefined)
  }
}

const config = await remoteTransferClientConfig()
const STOP_GRACE_MS = 40_000
const jobController = new AbortController()
const claimController = new AbortController()
let stopping = false
let grace: ReturnType<typeof setTimeout> | undefined
const stop = () => {
  if (stopping) {
    jobController.abort()
    return
  }
  stopping = true
  claimController.abort()
  grace = setTimeout(() => jobController.abort(), STOP_GRACE_MS)
  grace.unref()
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
try {
  await cleanupDirectScratch(config.root)
  const options = { ...config, signal: jobController.signal }
  await Promise.all([
    ...Array.from({ length: verificationSlots }, () => runQueue(claimController.signal, [() => runVerification(options)])),
    runQueue(claimController.signal, [
      () => runArchive({ ...options, signal: AbortSignal.any([jobController.signal, AbortSignal.timeout(archiveTimeoutMs)]) }),
    ]),
  ])
} finally {
  claimController.abort()
  jobController.abort()
  if (grace) clearTimeout(grace)
  process.off('SIGINT', stop)
  process.off('SIGTERM', stop)
}
