import { expireArchives } from './modules/archive/expiry.js'
import { archiveRouter } from './modules/archive/control.js'
import { verificationRouter } from './modules/uploads/verification-queue.js'
import express from 'express'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import { isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { prisma } from './config/prisma.js'
import { recoveryCoordinatorPort, remoteRecoveryTlsPaths } from './config/remote-recovery-server.js'
import { errorMiddleware } from './middleware/error.middleware.js'
import { backfillRecoveryFailures } from './modules/recovery/backfill.js'
import { DirectControl } from './modules/recovery/direct-control.js'
import { directRecoveryRouter } from './modules/recovery/direct.routes.js'
import { resumeVerifiedRecoveryJobs } from './modules/recovery/job.js'
import { authenticateRecoveryWorker, pinnedRecoveryWorker, type PinnedRecoveryWorker } from './modules/recovery/remote-auth.js'
import { tokenHash } from './modules/workers/runtime.js'

const requiredTasks = ['image.recovery', 'video.recovery']
const maintenanceMs = 300_000
const coordinatorPort = recoveryCoordinatorPort()

function requireBoth(pinned: PinnedRecoveryWorker) {
  if (pinned.tasks.length !== requiredTasks.length || !requiredTasks.every(task => pinned.tasks.includes(task))) {
    throw new Error('Direct recovery requires both recovery grants')
  }
}

async function assertPin(pinned: PinnedRecoveryWorker) {
  const current = await pinnedRecoveryWorker()
  requireBoth(current)
  if (current.workerId !== pinned.workerId || current.ownerId !== pinned.ownerId ||
    current.credentialHash !== pinned.credentialHash || current.tasks.length !== pinned.tasks.length ||
    !pinned.tasks.every(task => current.tasks.includes(task))) throw new Error('Recovery worker authorization revoked')
}

function rethrowUnlessAborted(signal: AbortSignal, error: unknown) {
  if (!signal.aborted) throw error
}

async function maintain(pinned: PinnedRecoveryWorker, signal: AbortSignal) {
  let backfill: string | null = null
  let resume: string | undefined
  while (!signal.aborted) {
    await assertPin(pinned)
    await expireArchives(pinned.ownerId, signal)
    backfill = await backfillRecoveryFailures({ afterId: backfill ?? undefined, limit: 20, ownerId: pinned.ownerId })
    resume = await resumeVerifiedRecoveryJobs(resume, pinned.ownerId)
    try { await delay(maintenanceMs, undefined, { signal }) } catch (error) {
      rethrowUnlessAborted(signal, error)
    }
  }
}

async function createCoordinator(pinned: PinnedRecoveryWorker, control: DirectControl) {
  const { cert, key } = remoteRecoveryTlsPaths()
  if (cert === undefined || key === undefined || !isAbsolute(cert) || !isAbsolute(key)) {
    throw new Error('Recovery coordinator requires absolute TLS certificate and key paths')
  }
  const app = express()
  app.disable('x-powered-by')
  app.use(directRecoveryRouter(control, async token => {
    await assertPin(pinned)
    if (tokenHash(token) !== pinned.credentialHash) throw new Error('Recovery worker authorization revoked')
    const worker = await authenticateRecoveryWorker(token)
    if (worker.workerId !== pinned.workerId || worker.ownerId !== pinned.ownerId ||
      !requiredTasks.every(task => worker.tasks.includes(task))) throw new Error('Recovery worker authorization revoked')
  }))
  app.use('/archive', archiveRouter(pinned))
  app.use('/verification', verificationRouter(pinned))
  app.use(errorMiddleware)
  const server = createServer({ cert: await readFile(cert), key: await readFile(key) }, app)
  server.requestTimeout = 30_000
  return server
}

async function main() {
  const pinned = await pinnedRecoveryWorker()
  requireBoth(pinned)
  const control = new DirectControl(pinned)
  const server = await createCoordinator(pinned, control)
  const controller = new AbortController()
  const shutdown = () => controller.abort()
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(coordinatorPort, '127.0.0.1', resolve)
    })
    await maintain(pinned, controller.signal)
  } finally {
    controller.abort()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await control.close()
    process.removeListener('SIGINT', shutdown)
    process.removeListener('SIGTERM', shutdown)
    await prisma.$disconnect()
  }
}

void main().catch(() => {
  process.stderr.write('Direct recovery coordinator failed.\n')
  process.exitCode = 1
})
