import { expireArchives } from './modules/archive/expiry.js'
import { archiveRouter } from './modules/archive/control.js'
import { verificationRouter } from './modules/uploads/verification-queue.js'
import express from 'express'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import { isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { prisma } from './config/prisma.js'
import { transferCoordinatorPort, remoteTransferTlsPaths } from './config/remote-transfer-server.js'
import { errorMiddleware } from './middleware/error.middleware.js'
import { directWorkerAuth } from './modules/workers/direct-auth.js'
import { authenticateTransferWorker, pinnedTransferWorker, type PinnedTransferWorker } from './modules/verification/remote-auth.js'
import { tokenHash } from './modules/workers/runtime.js'

const requiredTasks = ['image.transfer', 'video.transfer']
const maintenanceMs = 300_000
const coordinatorPort = transferCoordinatorPort()

function requireBoth(pinned: PinnedTransferWorker) {
  if (pinned.tasks.length !== requiredTasks.length || !requiredTasks.every(task => pinned.tasks.includes(task))) {
    throw new Error('Direct transfer requires both rendition grants')
  }
}

async function assertPin(pinned: PinnedTransferWorker) {
  const current = await pinnedTransferWorker()
  requireBoth(current)
  if (current.workerId !== pinned.workerId || current.ownerId !== pinned.ownerId ||
    current.credentialHash !== pinned.credentialHash || current.tasks.length !== pinned.tasks.length ||
    !pinned.tasks.every(task => current.tasks.includes(task))) throw new Error('Transfer worker authorization revoked')
}

function rethrowUnlessAborted(signal: AbortSignal, error: unknown) {
  if (!signal.aborted) throw error
}

async function maintain(pinned: PinnedTransferWorker, signal: AbortSignal) {
  while (!signal.aborted) {
    await assertPin(pinned)
    await expireArchives(pinned.ownerId, signal)
    try { await delay(maintenanceMs, undefined, { signal }) } catch (error) {
      rethrowUnlessAborted(signal, error)
    }
  }
}

async function createCoordinator(pinned: PinnedTransferWorker) {
  const { cert, key } = remoteTransferTlsPaths()
  if (cert === undefined || key === undefined || !isAbsolute(cert) || !isAbsolute(key)) {
    throw new Error('Recovery coordinator requires absolute TLS certificate and key paths')
  }
  const app = express()
  app.disable('x-powered-by')
  app.use(directWorkerAuth(async token => {
    await assertPin(pinned)
    if (tokenHash(token) !== pinned.credentialHash) throw new Error('Transfer worker authorization revoked')
    const worker = await authenticateTransferWorker(token)
    if (worker.workerId !== pinned.workerId || worker.ownerId !== pinned.ownerId ||
      !requiredTasks.every(task => worker.tasks.includes(task))) throw new Error('Transfer worker authorization revoked')
  }))
  app.use('/archive', archiveRouter(pinned))
  app.use('/verification', verificationRouter(pinned))
  app.use(errorMiddleware)
  const server = createServer({ cert: await readFile(cert), key: await readFile(key) }, app)
  server.requestTimeout = 30_000
  return server
}

async function main() {
  const pinned = await pinnedTransferWorker()
  requireBoth(pinned)
  const server = await createCoordinator(pinned)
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
    process.removeListener('SIGINT', shutdown)
    process.removeListener('SIGTERM', shutdown)
    await prisma.$disconnect()
  }
}

void main().catch(() => {
  process.stderr.write('Direct transfer coordinator failed.\n')
  process.exitCode = 1
})
