import { Router, json, type Request } from 'express'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import { requestCallback } from '../../middleware/express-callback.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import type { RecoveryBridge } from './remote-bridge.js'

const maxProfileLength = 128
const maxProfiles = 64
const bearerPrefixLength = 'bearer '.length
const maxEncodedResultLength = 16_384

const capabilities = z.strictObject({
  tasks: z.array(z.strictObject({
    task: z.enum(['image.recovery', 'video.recovery']),
    recoveryVersion: z.literal(1),
    profiles: z.array(z.string().min(1).max(maxProfileLength)).max(maxProfiles),
    maxInputBytes: z.number().int().positive().safe(),
    maxOutputBytes: z.number().int().positive().safe(),
  })).min(1).max(2).refine(tasks => new Set(tasks.map(item => item.task)).size === tasks.length),
})

function badRequest(): never { throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid request.') }
function denied(): never { throw new HttpError(HTTP.UNAUTHORIZED, 'PROCESSING_AUTH', 'Processing worker authentication failed.') }

function header(req: Request): string {
  const values = req.headersDistinct['x-recovery-lease']
  if (values?.length !== 1 || values[0] === '') badRequest()
  return values[0]
}

function bearer(req: Request): string {
  const values = req.headersDistinct.authorization
  if (values?.length !== 1 || !/^bearer [\x21-\x7e]{1,512}$/i.test(values[0])) denied()
  return values[0].slice(bearerPrefixLength)
}

// WHY: Worker credentials must only reach the dedicated loopback coordinator, not the public API.
export function recoveryRouter(bridge: RecoveryBridge, authorize: (token: string) => Promise<{ workerId: string; tasks: string[] }>): Router {
  const router = Router()
  router.use(requestCallback(([_req, res, next]) => {
    res.set('Cache-Control', 'no-store')
    next()
  }))
  const authenticate = async (req: Request) => await authorize(bearer(req))
  const leaseFor = async (req: Request) => {
    const worker = await authenticate(req)
    const lease = header(req)
    const task = bridge.taskFor(worker.workerId, lease)
    if (!worker.tasks.includes(task)) denied()
    return { worker, lease }
  }

  router.post('/claim', json({ limit: '16kb', strict: true }), requestCallback(async ([req, res, next]) => {
    try {
      const worker = await authenticate(req)
      const parsed = capabilities.safeParse(req.body)
      if (!parsed.success) badRequest()
      const allowed = { tasks: parsed.data.tasks.filter(item => worker.tasks.includes(item.task)) }
      if (allowed.tasks.length === 0) denied()
      const claim = bridge.claim(worker.workerId, allowed)
      if (claim === null) { res.status(HTTP.NO_CONTENT).end(); return }
      const record = claim as Record<string, unknown>
      if (typeof record.lease !== 'string' || typeof record.task !== 'string' ||
        !allowed.tasks.some(item => item.task === record.task)) {
        throw new Error('Invalid recovery bridge claim')
      }
      res.json(claim)
    } catch (error) { next(error) }
  }))
  router.get('/input', requestCallback(async ([req, res, next]) => {
    try {
      const { worker, lease } = await leaseFor(req)
      const input = await bridge.input(worker.workerId, lease)
      res.type('application/octet-stream')
      await pipeline(input, res)
    } catch (error) { next(error) }
  }))
  router.post('/renew', requestCallback(async ([req, res, next]) => {
    try {
      const { worker, lease } = await leaseFor(req)
      bridge.renew(worker.workerId, lease)
      res.status(HTTP.NO_CONTENT).end()
    } catch (error) { next(error) }
  }))
  router.post('/complete', requestCallback(async ([req, res, next]) => {
    try {
      const { worker, lease } = await leaseFor(req)
      if (req.get('content-type') !== 'application/octet-stream') badRequest()
      const values = req.headersDistinct['x-recovery-result']
      if (values?.length !== 1 || values[0] === '') badRequest()
      const encoded = values[0]
      if (encoded.length > maxEncodedResultLength || !/^[A-Za-z0-9_-]+$/.test(encoded)) badRequest()
      let metadata: unknown
      try { metadata = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) } catch { badRequest() }
      await bridge.complete({ workerId: worker.workerId, lease, metadata, body: req, reauthorize: async () => {
        const current = await leaseFor(req)
        if (current.worker.workerId !== worker.workerId || current.lease !== lease) denied()
      } })
      res.status(HTTP.NO_CONTENT).end()
    } catch (error) { next(error) }
  }))
  return router
}
