import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { startContentVerification } from './modules/uploads/verification-queue.js'
import { startExpirySweep } from './modules/uploads/upload-expiry.js'
import { app, initializeExtensions, startExtensions } from './app.js'
import { env } from './config/env.js'
import { HTTP } from './utils/http-status.js'

// WHY: Match nginx’s one-hour transfer limit without timing out continuously active uploads.
const REQUEST_TIMEOUT_MS = 3_600_000
const SOCKET_IDLE_TIMEOUT_MS = 3_600_000
const HEADERS_TIMEOUT_MS = 66_000
const KEEP_ALIVE_TIMEOUT_MS = 65_000

// WHY: Match nginx’s extra MiB for multipart boundaries, headers, and metadata.
export const UPLOAD_REQUEST_OVERHEAD_BYTES = 1_048_576
export const MAX_UPLOAD_REQUEST_BYTES = env.MAX_UPLOAD_BYTES + UPLOAD_REQUEST_OVERHEAD_BYTES

const UPLOAD_REQUEST_PATH = /^\/(?:uploads(?:\/|$)|api\/v1\/uploads(?:\/|$))/

function isUploadRequest(method: string | undefined, url: string | undefined) {
  if (method !== 'POST' && method !== 'PUT') return false
  const path = (url ?? '').split('?', 1)[0]
  return UPLOAD_REQUEST_PATH.test(path)
}

function readContentLength(value: string | string[] | undefined) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return undefined
  const length = Number(value)
  return Number.isSafeInteger(length) ? length : Number.POSITIVE_INFINITY
}

function rejectUploadRequest(req: IncomingMessage, res: ServerResponse) {
  if (res.headersSent) {
    req.destroy()
    return
  }
  const body = JSON.stringify({ code: 'UPLOAD_TOO_LARGE', message: 'Upload request body exceeds the maximum allowed size.' })
  res.writeHead(HTTP.CONTENT_TOO_LARGE, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    Connection: 'close',
  })
  res.end(body)
  // WHY: Stop provider reads after flushing the rejection, not before.
  res.once('finish', () => { if (!req.complete) req.destroy() })
}

const server = createServer((req, res) => {
  if (!isUploadRequest(req.method, req.url)) {
    app(req, res)
    return
  }

  const declaredLength = readContentLength(req.headers['content-length'])
  if (declaredLength !== undefined) {
    if (declaredLength > MAX_UPLOAD_REQUEST_BYTES) {
      rejectUploadRequest(req, res)
      return
    }
    app(req, res)
    return
  }

  // WHY: Count chunked uploads without buffering or consuming bytes before the route attaches its reader.
  let received = 0
  let rejected = false
  const cleanup = () => { req.off('data', onData) }
  function onData(chunk: Buffer | string) {
    received += Buffer.byteLength(chunk)
    if (received <= MAX_UPLOAD_REQUEST_BYTES || rejected) return
    rejected = true
    req.off('data', onData)
    req.unpipe()
    req.pause()
    rejectUploadRequest(req, res)
  }
  req.on('data', onData)
  req.pause()
  res.once('finish', cleanup)
  res.once('close', cleanup)
  app(req, res)
})

server.requestTimeout = REQUEST_TIMEOUT_MS
server.timeout = SOCKET_IDLE_TIMEOUT_MS
server.headersTimeout = HEADERS_TIMEOUT_MS
server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS

async function listen() {
  await initializeExtensions()
  server.listen({ port: env.APP_PORT, host: env.APP_HOST }, () => {
    startExpirySweep()
    startContentVerification(server)
    process.stdout.write(`Backend listening on port ${env.APP_PORT}\n`)
  })
  await startExtensions()
}

void listen().catch(() => {
  process.stderr.write('Backend extension initialization failed.\n')
  server.close()
  process.exitCode = 1
})
