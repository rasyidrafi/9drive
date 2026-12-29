import { workerRecoveryPolicy } from '../config/recovery.js'
import { setTimeout } from 'node:timers/promises'
import { startRecoveryWorker } from '../modules/recovery/runtime.js'
import { prisma } from '../config/prisma.js'
import { workerMode } from '../config/worker-execution.js'

async function wait(ms: number, signal: AbortSignal) {
  try { await setTimeout(ms, undefined, { signal }) } catch (error) { if (!signal.aborted) throw error }
}

const root = process.env.MEDIA_RECOVERY_DIRECTORY
if (root === undefined || root === '' || workerMode() === 'external-only') throw new Error('Trusted recovery requires a private root and a permitted built-in worker')
const controller = new AbortController()
const shutdown = () => controller.abort()
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
try {
  await startRecoveryWorker({ root, signal: controller.signal, wait, policy: workerRecoveryPolicy(process.env) })
} finally {
  process.removeListener('SIGINT', shutdown)
  process.removeListener('SIGTERM', shutdown)
  await prisma.$disconnect()
}
