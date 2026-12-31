import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { HTTP } from '../../utils/http-status.js'
import { single, IngressAuth } from './ingress-auth.js'
import { IngressCopy } from './ingress-copy.js'
import { IngressJobs } from './ingress-jobs.js'
import { IngressQueue } from './ingress-queue.js'
import type { IngressOptions } from './ingress-types.js'

const requestTimeoutMs = 30_000
const headersTimeoutMs = 10_000
const maxConnections = 64
function emptyClaim(req: IncomingMessage) {
  const length = single(req, 'content-length')
  return (length === undefined || length === '0') && (req.headersDistinct['content-length']?.length ?? 0) <= 1 &&
    req.headers['transfer-encoding'] === undefined && req.headers['content-encoding'] === undefined
}
function respond(res: ServerResponse, status: number) {
  res.writeHead(status, { 'Cache-Control': 'no-store' })
  res.end()
}
function handler(options: { auth: IngressAuth; jobs: IngressJobs; copy: IngressCopy }) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST' || (req.url !== '/claim' && req.url !== '/copy')) return respond(res, HTTP.NOT_FOUND)
    const worker = await options.auth.authenticate(req)
    if (worker === null) return respond(res, HTTP.UNAUTHORIZED)
    await options.jobs.sweep()
    if (req.url === '/copy') return respond(res, await options.copy.copy(req, worker))
    if (!emptyClaim(req)) return respond(res, HTTP.BAD_REQUEST)
    const job = await options.jobs.claim(worker)
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    return res.end(JSON.stringify({ job }))
  }
}
async function listen(options: { port: number; handle: (req: IncomingMessage, res: ServerResponse) => Promise<unknown> }) {
  const server = createServer((req, res) => {
    req.setTimeout(requestTimeoutMs, () => req.destroy())
    void options.handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(HTTP.INTERNAL_SERVER_ERROR); res.end() })
  })
  server.requestTimeout = requestTimeoutMs
  server.headersTimeout = headersTimeoutMs
  server.maxConnections = maxConnections
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  return server
}
export async function startReplicaIngress(options: IngressOptions): Promise<() => void> {
  let stopped = false
  const queue = new IngressQueue(options)
  const auth = new IngressAuth(options, () => stopped)
  const jobs = new IngressJobs(options, queue, auth, () => stopped)
  const copy = new IngressCopy(options, queue, jobs, auth)
  if (options.store !== undefined) {
    try {
      const now = Date.now()
      for (const stored of await options.store.load()) {
        if (stored.lease !== undefined && stored.lease.expiresAt > now) jobs.restoreLease(stored)
        else if (stored.lease !== undefined) queue.restoreDeferred(stored)
        else queue.restorePending(stored)
      }
    } catch { console.warn('{"event":"thumbnail_queue_load_failed"}') }
  }
  const server = await listen({ port: options.settings.port, handle: handler({ auth, jobs, copy }) })
  let unsubscribe: () => void
  try { unsubscribe = options.enqueueSource(queue.hint) } catch (error) { server.close(); throw error }
  return () => { stopped = true; unsubscribe(); queue.stop(); jobs.stop(); server.closeAllConnections(); server.close() }
}
