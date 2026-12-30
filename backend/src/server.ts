import { createServer, type ServerResponse } from 'node:http'
import { startThumbnailReplicas } from './modules/thumbnail-replicas/runtime.js'
import { startExpirySweep } from './modules/uploads/upload-expiry.js'
import { app, initializeExtensions, startExtensions } from './app.js'
import { env } from './config/env.js'
import { HTTP } from './utils/http-status.js'

const REQUEST_TIMEOUT_MS = 60_000
const SOCKET_IDLE_TIMEOUT_MS = 60_000
const HEADERS_TIMEOUT_MS = 30_000
const KEEP_ALIVE_TIMEOUT_MS = 15_000
const MAX_METADATA_BYTES = 1_048_576

function rejectBody(res: ServerResponse, status: number) {
  res.writeHead(status, { Connection: 'close', 'Cache-Control': 'no-store' })
  res.end()
}

const server = createServer((req, res) => {
  const length = Number(req.headers['content-length'] ?? 0)
  if (!Number.isSafeInteger(length) || length > MAX_METADATA_BYTES) return rejectBody(res, HTTP.CONTENT_TOO_LARGE)
  if (length > 0 || req.headers['transfer-encoding'] !== undefined) {
    const type = req.headers['content-type']?.split(';').at(0)?.trim().toLowerCase()
    if (type !== 'application/json') return rejectBody(res, HTTP.UNSUPPORTED_MEDIA_TYPE)
  }
  app(req, res)
})

server.requestTimeout = REQUEST_TIMEOUT_MS
server.timeout = SOCKET_IDLE_TIMEOUT_MS
server.headersTimeout = HEADERS_TIMEOUT_MS
server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS

async function listen() {
  if (env.TRUSTED_COMPRESSION_WORKER_ID === undefined) throw new Error('Missing trusted compression worker ID')
  await initializeExtensions()
  const stopReplicas = await startThumbnailReplicas()
  server.once('close', stopReplicas)
  server.listen({ port: env.APP_PORT, host: env.APP_HOST }, () => {
    startExpirySweep()
    process.stdout.write(`Backend listening on port ${env.APP_PORT}\n`)
  })
  await startExtensions()
}

void listen().catch(() => {
  process.stderr.write('Backend startup failed. Check trusted worker configuration and extensions.\n')
  server.close()
  process.exitCode = 1
})
