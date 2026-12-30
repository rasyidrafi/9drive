import { runArchive } from './modules/archive/worker.js'
import { runVerification } from './modules/verification/direct-verification.js'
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
    if (!controller.signal.aborted) console.error('Direct worker attempt failed', failureStage(error))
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
const controller = new AbortController()
const stop = () => controller.abort()
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
try {
  await cleanupDirectScratch(config.root)
  const { signal } = controller
  const options = { ...config, signal }
  await Promise.all([
    runQueue(signal, [() => runVerification(options)]),
    runQueue(signal, [
      () => runArchive({ ...options, signal: AbortSignal.any([signal, AbortSignal.timeout(archiveTimeoutMs)]) }),
    ]),
  ])
} finally {
  process.removeListener('SIGINT', stop)
  process.removeListener('SIGTERM', stop)
}
