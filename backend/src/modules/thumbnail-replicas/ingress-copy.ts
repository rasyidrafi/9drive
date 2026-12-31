import type { IncomingMessage } from 'node:http'
import { HTTP } from '../../utils/http-status.js'
import { single, type IngressAuth } from './ingress-auth.js'
import type { IngressJobs } from './ingress-jobs.js'
import type { IngressQueue } from './ingress-queue.js'
import type { IngressOptions, Lease, Worker } from './ingress-types.js'

const maxBodyBytes = 16_777_216
async function body(req: IncomingMessage, size: number) {
  const result = Buffer.allocUnsafe(size)
  let total = 0
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (part.length > size - total) throw new Error('Invalid body')
    part.copy(result, total)
    total += part.length
  }
  if (total !== size) throw new Error('Invalid body')
  return result
}
function validHeaders(req: IncomingMessage, lease: Lease) {
  const size = lease.cover.artifact.receipt.bytes
  return single(req, 'content-type') === 'image/webp' && single(req, 'content-length') === String(size) &&
    req.headers['transfer-encoding'] === undefined && req.headers['content-encoding'] === undefined && lease.expires > Date.now()
}
export class IngressCopy {
  private activeBytes = 0
  constructor(private readonly options: IngressOptions, private readonly queue: IngressQueue,
    private readonly jobs: IngressJobs, private readonly auth: IngressAuth) {}
  private async receive({ req, lease, worker }: { req: IncomingMessage; lease: Lease; worker: Worker }) {
    const size = lease.cover.artifact.receipt.bytes
    if (!await this.auth.current(worker, lease.cover)) return HTTP.FORBIDDEN
    if (this.activeBytes + size > maxBodyBytes) return HTTP.SERVICE_UNAVAILABLE
    this.activeBytes += size
    try {
      const bytes = await body(req, size)
      const disk = this.options.disk(lease.cover.target.kind)
      if (disk === undefined) return HTTP.CONFLICT
      const written = await disk.put({ cover: lease.cover, bytes,
        current: async () => lease.expires > Date.now() && await this.auth.current(worker, lease.cover) })
      return written ? HTTP.NO_CONTENT : HTTP.CONFLICT
    } finally { this.activeBytes -= size }
  }
  async copy(req: IncomingMessage, worker: Worker) {
    const token = single(req, 'x-worker-lease')
    if (token === undefined || !/^[a-f0-9]{64}$/.test(token)) return HTTP.BAD_REQUEST
    const lease = await this.jobs.consume(token, worker)
    if (lease === undefined) return HTTP.FORBIDDEN
    let status: number = HTTP.CONFLICT
    try {
      status = validHeaders(req, lease) ? await this.receive({ req, lease, worker }) : HTTP.BAD_REQUEST
      return status
    } finally {
      await this.queue.finish(lease.entry)
      if (status !== HTTP.NO_CONTENT) await this.queue.retry(lease.entry)
    }
  }
}
