import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { startExpirySweep } from './modules/uploads/upload-expiry.js'
import { app, startExtensions } from './app.js'
import { env } from './config/env.js'

// Keep these aligned with the proxy timeouts (nginx uses 3600s for active
// transfers and 60s for connecting). The total request deadline is bounded,
// while the socket timeout still allows long, continuously active uploads.
const REQUEST_TIMEOUT_MS = 60 * 60_000
const SOCKET_IDLE_TIMEOUT_MS = 60 * 60_000
const HEADERS_TIMEOUT_MS = 66_000
const KEEP_ALIVE_TIMEOUT_MS = 65_000

// A maximum-size file in the form multipart endpoint needs room for its
// boundary lines, part headers, and metadata fields. Nginx's upload ceiling
// uses the same 1 MiB allowance (5121m for the default 5 GiB upload limit).
export const UPLOAD_REQUEST_OVERHEAD_BYTES = 1024 * 1024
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
  res.writeHead(413, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    Connection: 'close',
  })
  res.end(body)
  // Stop handlers/providers from continuing to read once the response flushes.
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

  // Chunked uploads have no declared length. Observe the stream without
  // buffering it; pause until the route attaches its own reader/pipe.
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
server.listen(env.APP_PORT, () => {
  startExpirySweep()
  startExtensions()
  console.log(`Backend running on http://localhost:${env.APP_PORT}`)
})
