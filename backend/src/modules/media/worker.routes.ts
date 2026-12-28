import { maxAnimationFrames } from '../media-frames/timeline.js'
import { parseMediaDimensions } from '../media-frames/dimensions.js'
import { renewalProgress } from '../workers/progress.js'
import { privateResponse } from '../../middleware/private-response.middleware.js'
import { errorCallback, requestCallback } from '../../middleware/express-callback.js'
import { HTTP } from '../../utils/http-status.js'
import { supportedFormats as SUPPORTED_FORMATS, maxResultBytes as MAX_RESULT_BYTES } from './profile.js'
import express, {
  Router, type ErrorRequestHandler, type Request, type RequestHandler, type Response,
} from 'express'
import { z } from 'zod'
import { HttpError } from '../../utils/http-error.js'
import { authenticate, heartbeat } from './auth.js'
import { resourceSchema } from './heartbeat-schema.js'
import { serveInput } from './input.js'
import { claim, fail, renew } from './scheduler.js'
import { publish } from './storage.js'
import type { MediaClaim, WorkerIdentity } from './types.js'

export { SUPPORTED_FORMATS, MAX_RESULT_BYTES }
export const MAX_FORMATS = SUPPORTED_FORMATS.length
export const MAX_CAPACITY = 64

export type WorkerRouterDeps = {
  authenticate: (token: string) => Promise<WorkerIdentity>
  heartbeat: typeof heartbeat
  claim: (worker: WorkerIdentity) => Promise<MediaClaim | null>
  renew: typeof renew
  fail: typeof fail
  serveInput: typeof serveInput
  publish: typeof publish
}

type AuthedRequest = Request & { mediaWorker?: WorkerIdentity }

// WHY: Node may merge or discard duplicate values in req.headers. Authenticate only one raw occurrence.
const FIRST_YEAR = 1900
const DAY_MS = 86_400_000
const MAX_DELAY_MS = 120_000
const captureSchema = z.strictObject({
  capturedAt: z.iso.datetime().transform(value => new Date(value)).refine(date => date.getUTCFullYear() >= FIRST_YEAR && date.getTime() <= Date.now() + DAY_MS).nullable(),
  delays: z.array(z.int().nonnegative().max(MAX_DELAY_MS)).min(2).max(maxAnimationFrames).optional(),
})

function captureMetadata(raw: string | undefined) {
  if (raw === undefined) return undefined
  try { return captureSchema.safeParse(JSON.parse(raw)).data } catch { return undefined }
}

function singleHeader(values: string[] | undefined): string | undefined {
  return values?.length === 1 ? values[0] : undefined
}

function denied(): never {
  throw new HttpError(HTTP.UNAUTHORIZED, 'MEDIA_AUTH_INVALID', 'Media worker authentication failed.')
}

function validationError(): never {
  throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid request.')
}

function staleLease(): HttpError {
  return new HttpError(HTTP.CONFLICT, 'LEASE_STALE', 'Lease is no longer valid.')
}

function invalidResult(): HttpError {
  return new HttpError(HTTP.BAD_REQUEST, 'MEDIA_INVALID_RESULT', 'Invalid thumbnail result.')
}

function resultTooLarge(): HttpError {
  return new HttpError(HTTP.CONTENT_TOO_LARGE, 'MEDIA_RESULT_TOO_LARGE', 'Thumbnail result is too large.')
}

const tokenPattern = /^[\x21-\x7e]{1,512}$/
const leasePattern = /^[\x21-\x7e]{1,512}$/
const failureCodePattern = /^[A-Z][A-Z0-9_]{0,47}$/
const bearerPrefix = 'bearer '
const riffMarkerBytes = 4
const webpMarkerOffset = 8
const webpHeaderBytes = 12
const jobIdSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)

const heartbeatSchema = z.strictObject({
  protocolVersion: z.literal(2),
  capabilities: z.strictObject({ concurrency: z.number().int().min(1).max(MAX_CAPACITY),
  formats: z.array(z.enum(SUPPORTED_FORMATS)).min(1).max(MAX_FORMATS).refine(
    values => new Set(values).size === values.length,
    { message: 'Duplicate format.' },
  ), resources: resourceSchema.optional() }),
})
const emptySchema = z.strictObject({})
const failSchema = z.strictObject({
  code: z.string().regex(failureCodePattern),
})

function parseBody<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) validationError()
  return parsed.data
}

// DESIGN: An absent body is equivalent to the documented empty JSON object.
function parseEmptyBody(value: unknown) {
  return parseBody(emptySchema, value === undefined ? {} : value)
}

function parseJobId(req: Request): string {
  const parsed = jobIdSchema.safeParse(req.params.id)
  if (!parsed.success) throw new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
  return parsed.data
}

function parseLease(req: Request): string {
  const lease = singleHeader(req.headersDistinct['x-worker-lease'])
  if (lease === undefined || !leasePattern.test(lease)) throw staleLease()
  return lease
}

function workerOf(req: Request): WorkerIdentity {
  const worker: unknown = (req as AuthedRequest).mediaWorker
  if (!isWorkerIdentity(worker)) denied()
  return worker
}

function isWorkerIdentity(worker: unknown): worker is WorkerIdentity {
  return typeof worker === 'object' && worker !== null
    && 'id' in worker && typeof worker.id === 'string'
    && 'userId' in worker && (typeof worker.userId === 'string' || worker.userId === null)
}

function isWebp(data: Buffer): boolean {
  return data.length >= webpHeaderBytes &&
    data.toString('ascii', 0, riffMarkerBytes) === 'RIFF' &&
    data.toString('ascii', webpMarkerOffset, webpHeaderBytes) === 'WEBP'
}

const resultBodyLimit = express.raw({
  type: 'image/webp',
  limit: MAX_RESULT_BYTES,
  inflate: false,
})

const requireResultHeaders: RequestHandler = requestCallback(([req, , next]) => {
  const contentType = singleHeader(req.headersDistinct['content-type'])
  if (contentType?.trim().toLowerCase() !== 'image/webp') {
    throw new HttpError(HTTP.UNSUPPORTED_MEDIA_TYPE, 'MEDIA_UNSUPPORTED', 'Result must be image/webp.')
  }
  const encodings = req.headersDistinct['content-encoding'] ?? []
  if (encodings.length > 0 && singleHeader(encodings)?.trim().toLowerCase() !== 'identity') {
    throw new HttpError(HTTP.UNSUPPORTED_MEDIA_TYPE, 'MEDIA_UNSUPPORTED', 'Result must not use a content encoding.')
  }
  next()
})

const parseResultBody: RequestHandler = requestCallback(([req, res, next]) => {
  resultBodyLimit(req, res, (error?: unknown) => {
    if (error == null) return next()
    const status = typeof error === 'object' && 'status' in error
      ? error.status
      : undefined
    if (status === HTTP.CONTENT_TOO_LARGE) {
      res.set('Connection', 'close')
      return next(resultTooLarge())
    }
    if (status === HTTP.UNSUPPORTED_MEDIA_TYPE) {
      return next(new HttpError(HTTP.UNSUPPORTED_MEDIA_TYPE, 'MEDIA_UNSUPPORTED', 'Result must not use a content encoding.'))
    }
    if (status === HTTP.BAD_REQUEST) return next(new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid request.'))
    next(error)
  })
})

const parseJobRequest: RequestHandler = requestCallback(([req, res, next]) => {
  res.locals.mediaJobId = parseJobId(req)
  res.locals.mediaLease = parseLease(req)
  next()
})

function jobOf(res: Response): { id: string; lease: string } {
  const id: unknown = res.locals.mediaJobId
  const lease: unknown = res.locals.mediaLease
  if (typeof id !== 'string') throw new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
  if (typeof lease !== 'string') throw staleLease()
  return { id, lease }
}

const defaultDeps: WorkerRouterDeps = { authenticate, heartbeat, claim, renew, fail, serveInput, publish }

function workerAuthentication(authenticateWorker: WorkerRouterDeps['authenticate']): RequestHandler {
  return requestCallback(async ([req, , next]) => {
    const authedRequest: AuthedRequest = req
    const authorization = singleHeader(req.headersDistinct.authorization)
    if (authorization === undefined || !authorization.toLowerCase().startsWith(bearerPrefix)) denied()
    const token = authorization.slice(bearerPrefix.length)
    if (!tokenPattern.test(token)) denied()
    authedRequest.mediaWorker = await authenticateWorker(token)
    next()
  })
}

// WHY: Scheduler, input and storage rechecks can also reject a revoked worker.
const challengeWorker: ErrorRequestHandler = errorCallback(([error, , res, next]) => {
  if (error instanceof HttpError && error.status === HTTP.UNAUTHORIZED) res.set('WWW-Authenticate', 'Bearer')
  next(error)
})

function registerPollingRoutes(router: Router, deps: WorkerRouterDeps): void {
  const requireWorker = workerAuthentication(deps.authenticate)
  router.post('/heartbeat', requireWorker, async (req, res) => {
    const input = parseBody(heartbeatSchema, req.body)
    await deps.heartbeat({ worker: workerOf(req), capacity: input.capabilities.concurrency, formats: input.capabilities.formats, resources: input.capabilities.resources })
    res.status(HTTP.NO_CONTENT).end()
  })

  router.post('/claim', requireWorker, async (req, res) => {
    parseEmptyBody(req.body)
    const job = await deps.claim(workerOf(req))
    if (!job) return void res.json({ job: null })
    const { lease, expiresAt, ...details } = job
    res.json({ job: { ...details, leaseToken: lease, leaseExpiresAt: expiresAt } })
  })
}

function registerJobRoutes(router: Router, deps: WorkerRouterDeps): void {
  const requireWorker = workerAuthentication(deps.authenticate)
  router.post('/jobs/:id/renew', requireWorker, parseJobRequest, async (req, res) => {
    const progress = renewalProgress(req.body)
    const { id, lease } = jobOf(res)
    const expiresAt = await deps.renew({ worker: workerOf(req), id, lease, progress })
    if (!(expiresAt instanceof Date) || !Number.isFinite(expiresAt.getTime())) {
      throw new Error('Invalid lease expiry')
    }
    res.json({ expiresAt: expiresAt.toISOString() })
  })

  router.get('/jobs/:id/input', requireWorker, parseJobRequest, async (req, res) => {
    const { id, lease } = jobOf(res)
    await deps.serveInput({ req, res }, { worker: workerOf(req), id, lease })
  })

  router.put('/jobs/:id/result', requireWorker, parseJobRequest, requireResultHeaders, parseResultBody,
    async (req, res) => {
      const data: unknown = req.body
      if (!Buffer.isBuffer(data) || data.length === 0 || data.length > MAX_RESULT_BYTES || !isWebp(data)) {
        throw invalidResult()
      }
      const { id, lease } = jobOf(res)
      const capture = captureMetadata(req.get('X-9Drive-Capture'))
      const dimensions = parseMediaDimensions(req.get('X-9Drive-Dimensions'))
      await deps.publish({ worker: workerOf(req), id, lease, data, ...(capture && { capture }), ...(dimensions && { dimensions }) })
      res.status(HTTP.NO_CONTENT).end()
    })

  router.post('/jobs/:id/fail', requireWorker, parseJobRequest, async (req, res) => {
    const input = parseBody(failSchema, req.body)
    const { id, lease } = jobOf(res)
    await deps.fail({ worker: workerOf(req), id, lease, code: input.code })
    res.status(HTTP.NO_CONTENT).end()
  })
  router.post(['/jobs/:id/cancel', '/jobs/:id/retry'], requireWorker, parseJobRequest, async (req, res) => {
    parseEmptyBody(req.body)
    const { id, lease } = jobOf(res)
    await deps.fail({ worker: workerOf(req), id, lease, code: req.path.endsWith('/cancel') ? 'WORKER_CANCELLED' : 'TEMPORARY' })
    res.status(HTTP.NO_CONTENT).end()
  })
}

export function createWorkerRouter(deps: WorkerRouterDeps = defaultDeps): Router {
  const router = Router()
  router.use(privateResponse({ vary: ['Authorization', 'X-Worker-Lease'], nosniff: true }))
  registerPollingRoutes(router, deps)
  registerJobRoutes(router, deps)
  router.use(() => {
    throw new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
  })

  router.use(challengeWorker)

  return router
}

export const workerRouter = createWorkerRouter()
