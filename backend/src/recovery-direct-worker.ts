import { runArchive } from './modules/archive/worker.js'
import { runVerification } from './modules/recovery/direct-verification.js'
import { setTimeout as delay } from 'node:timers/promises'
import { remoteRecoveryClientConfig } from './config/remote-recovery-client.js'
import { cleanupDirectScratch, runDirectAttempt } from './modules/recovery/direct-client.js'
import { checkRecoverySandbox } from './modules/recovery/sandbox.js'

const archiveTimeoutMs = 1_800_000
const idleDelayMs = 2_000

async function processNext(signal: AbortSignal, operation: () => Promise<boolean>) {
  if (signal.aborted) return false
  try {
    return await operation()
  } catch {
    if (!controller.signal.aborted) console.error('Direct worker attempt failed')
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

const config = await remoteRecoveryClientConfig()
const controller = new AbortController()
const stop = () => controller.abort()
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
try {
  await cleanupDirectScratch(config.root)
  await checkRecoverySandbox(controller.signal)
  const { signal } = controller
  const options = { ...config, signal }
  // WHY: Verification streams without scratch. ZIP and repair share the disk budget and run one at a time.
  await Promise.all([
    runQueue(signal, [() => runVerification(options)]),
    runQueue(signal, [
      () => runDirectAttempt(options),
      () => runArchive({ ...options, signal: AbortSignal.any([signal, AbortSignal.timeout(archiveTimeoutMs)]) }),
    ]),
  ])
} finally {
  process.removeListener('SIGINT', stop)
  process.removeListener('SIGTERM', stop)
}
