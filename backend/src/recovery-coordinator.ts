import express from 'express'
import { readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:https'
import { isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { remoteRecoveryPolicy, remoteRecoveryRoot, remoteRecoveryTlsPaths } from './config/remote-recovery-server.js'
import { prisma } from './config/prisma.js'
import { errorMiddleware } from './middleware/error.middleware.js'
import { pinnedRecoveryWorker, authenticateRecoveryWorker, authorizeRecoveryPublication, type PinnedRecoveryWorker } from './modules/recovery/remote-auth.js'
import { RecoveryBridge } from './modules/recovery/remote-bridge.js'
import { recoveryRouter } from './modules/recovery/remote.routes.js'
import { startRecoveryWorker } from './modules/recovery/runtime.js'

const COORDINATOR_PORT = 9417
const REQUEST_TIMEOUT_MS = 7_260_000

async function waitForServer(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
}

async function listen(app: ReturnType<typeof express>): Promise<Server> {
  const { cert, key } = remoteRecoveryTlsPaths()
  if (cert === undefined || key === undefined || !isAbsolute(cert) || !isAbsolute(key)) {
    throw new Error('Recovery coordinator requires absolute TLS certificate and key paths')
  }
  const server = createServer({ cert: await readFile(cert), key: await readFile(key) }, app)
  server.requestTimeout = REQUEST_TIMEOUT_MS
  server.listen(COORDINATOR_PORT, '127.0.0.1')
  return server
}

function createApp(bridge: RecoveryBridge, pinned: PinnedRecoveryWorker) {
  const authorizePublication = async () => {
    const current = await pinnedRecoveryWorker()
    if (current.workerId !== pinned.workerId || current.ownerId !== pinned.ownerId ||
      current.credentialHash !== pinned.credentialHash || !pinned.tasks.every(task => current.tasks.includes(task))) {
      throw new Error('Recovery worker authorization revoked')
    }
  }
  const app = express()
  app.disable('x-powered-by')
  app.use(recoveryRouter(bridge, async token => {
    await authorizePublication()
    const worker = await authenticateRecoveryWorker(token)
    return { ...worker, tasks: worker.tasks.filter(task => pinned.tasks.includes(task)) }
  }))
  app.use(errorMiddleware)
  return app
}

async function main() {
  const root = remoteRecoveryRoot()
  if (root === undefined || root === '') throw new Error('Recovery coordinator requires a private root')
  const pinned = await pinnedRecoveryWorker()
  const bridge = new RecoveryBridge()
  const app = createApp(bridge, pinned)
  const controller = new AbortController()
  const shutdown = () => controller.abort()
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  const server = await listen(app)
  try {
    await waitForServer(server)
    await startRecoveryWorker({
      root, signal: controller.signal, policy: remoteRecoveryPolicy(),
      render: bridge.render, ownerId: pinned.ownerId,
      wait: async (ms, signal) => { try { await delay(ms, undefined, { signal }) } catch (error) { if (!signal.aborted) throw error } },
      authorizePublication: (tx, ownerId) => authorizeRecoveryPublication(tx, { pinned, ownerId }),
    })
  } finally {
    controller.abort()
    await new Promise<void>(resolve => server.close(() => resolve()))
    process.removeListener('SIGINT', shutdown)
    process.removeListener('SIGTERM', shutdown)
    await prisma.$disconnect()
  }
}

void main().catch(() => {
  process.stderr.write('Recovery coordinator failed.\n')
  process.exitCode = 1
})
