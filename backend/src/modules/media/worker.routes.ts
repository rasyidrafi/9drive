import { supportedFormats as SUPPORTED_FORMATS, maxResultBytes as MAX_RESULT_BYTES } from './profile.js'
import express, {
  Router, type NextFunction, type Request, type RequestHandler, type Response,
} from 'express'
import { z } from 'zod'
import { HttpError } from '../../utils/http-error.js'
import { authenticate, heartbeat } from './auth.js'
import { serveInput } from './input.js'
import { claim, fail, renew } from './scheduler.js'
import { publish } from './storage.js'
import type { MediaClaim, WorkerIdentity } from './types.js'

export { SUPPORTED_FORMATS, MAX_RESULT_BYTES }
export const MAX_FORMATS = SUPPORTED_FORMATS.length
export const MAX_CAPACITY = 64

export type WorkerRouterDeps = {
  authenticate: (token: string) => Promise<WorkerIdentity>
  heartbeat: (worker: WorkerIdentity, capacity: number, formats: string[]) => Promise<void>
  claim: (worker: WorkerIdentity) => Promise<MediaClaim | null>
  renew: (worker: WorkerIdentity, id: string, lease: string) => Promise<Date>
  fail: (worker: WorkerIdentity, id: string, lease: string, code: string) => Promise<void>
  serveInput: (req: Request, res: Response, worker: WorkerIdentity, id: string, lease: string) => Promise<void>
  publish: (worker: WorkerIdentity, id: string, lease: string, data: Buffer) => Promise<void>
}

type AuthedRequest = Request & { mediaWorker?: WorkerIdentity }

// Node exposes the raw header occurrences separately; req.headers[] would join
// two Authorization headers into one malformed value.
function headerValues(req: Request, name: string): string[] {
  const distinct = (req as Request & { headersDistinct?: Record<string, string[] | undefined> }).headersDistinct
  if (distinct && Object.prototype.hasOwnProperty.call(distinct, name)) {
    const values = distinct[name]
    return Array.isArray(values) ? values.filter((value): value is string => typeof value === 'string') : []
  }
  const value = req.headers[name]
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string')
  return []
}

function singleHeader(req: Request, name: string): string | undefined {
  const values = headerValues(req, name)
  return values.length === 1 ? values[0] : undefined
}

function setPrivateHeaders(res: Response) {
  res.set('Cache-Control', 'private, no-store')
  res.set('X-Content-Type-Options', 'nosniff')
  res.set('Vary', 'Authorization, X-Media-Lease')
}

function denied(res?: Response): never {
  res?.set('WWW-Authenticate', 'Bearer')
  throw new HttpError(401, 'MEDIA_AUTH_INVALID', 'Media worker authentication failed.')
}

function validationError(): never {
  throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid request.')
}

function staleLease(): HttpError {
  return new HttpError(409, 'LEASE_STALE', 'Lease is no longer valid.')
}

function invalidResult(): HttpError {
  return new HttpError(400, 'MEDIA_INVALID_RESULT', 'Invalid thumbnail result.')
}

function resultTooLarge(): HttpError {
  return new HttpError(413, 'MEDIA_RESULT_TOO_LARGE', 'Thumbnail result is too large.')
}

const tokenPattern = /^[\x21-\x7e]{1,512}$/
const leasePattern = /^[\x21-\x7e]{1,512}$/
const failureCodePattern = /^[A-Z][A-Z0-9_]{0,47}$/
const jobIdSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)

const heartbeatSchema = z.strictObject({
  capacity: z.number().int().min(1).max(MAX_CAPACITY),
  formats: z.array(z.enum(SUPPORTED_FORMATS)).min(1).max(MAX_FORMATS).refine(
    values => new Set(values).size === values.length,
    { message: 'Duplicate format.' },
  ),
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

// An absent body is equivalent to the documented empty JSON object.
function parseEmptyBody(value: unknown) {
  return parseBody(emptySchema, value === undefined ? {} : value)
}

function parseJobId(req: Request): string {
  const parsed = jobIdSchema.safeParse(req.params.id)
  if (!parsed.success) throw new HttpError(404, 'NOT_FOUND', 'Resource not found.')
  return parsed.data
}

function parseLease(req: Request): string {
  const lease = singleHeader(req, 'x-media-lease')
  if (!lease || !leasePattern.test(lease)) throw staleLease()
  return lease
}

function workerOf(req: Request): WorkerIdentity {
  const worker = (req as AuthedRequest).mediaWorker
  if (!worker) throw denied()
  return worker
}

function isWebp(data: Buffer): boolean {
  return data.length >= 12 &&
    data.toString('ascii', 0, 4) === 'RIFF' &&
    data.toString('ascii', 8, 12) === 'WEBP'
}

const resultBodyLimit = express.raw({
  type: 'image/webp',
  limit: MAX_RESULT_BYTES,
  inflate: false,
})

const requireResultHeaders: RequestHandler = (req, _res, next) => {
  try {
    const contentTypes = headerValues(req, 'content-type')
    if (contentTypes.length !== 1 || contentTypes[0].trim().toLowerCase() !== 'image/webp') {
      throw new HttpError(415, 'MEDIA_UNSUPPORTED', 'Result must be image/webp.')
    }
    const encodings = headerValues(req, 'content-encoding')
    if (encodings.length > 1 ||
        (encodings.length === 1 && encodings[0].trim().toLowerCase() !== 'identity')) {
      throw new HttpError(415, 'MEDIA_UNSUPPORTED', 'Result must not use a content encoding.')
    }
    next()
  } catch (error) {
    next(error)
  }
}

const parseResultBody: RequestHandler = (req, res, next) => {
  resultBodyLimit(req, res, ((error?: unknown) => {
    if (!error) return next()
    const status = typeof error === 'object' && error !== null && 'status' in error
      ? (error as { status?: unknown }).status
      : undefined
    if (status === 413) {
      res.set('Connection', 'close')
      return next(resultTooLarge())
    }
    if (status === 415) {
      return next(new HttpError(415, 'MEDIA_UNSUPPORTED', 'Result must not use a content encoding.'))
    }
    if (status === 400) return next(new HttpError(400, 'VALIDATION_ERROR', 'Invalid request.'))
    next(error)
  }) as NextFunction)
}

const parseJobRequest: RequestHandler = (req, res, next) => {
  try {
    res.locals.mediaJobId = parseJobId(req)
    res.locals.mediaLease = parseLease(req)
    next()
  } catch (error) {
    next(error)
  }
}

function jobOf(res: Response): { id: string; lease: string } {
  return { id: res.locals.mediaJobId as string, lease: res.locals.mediaLease as string }
}

const defaultDeps: WorkerRouterDeps = { authenticate, heartbeat, claim, renew, fail, serveInput, publish }

export function createWorkerRouter(deps: WorkerRouterDeps = defaultDeps): Router {
  const router = Router()

  const requireWorker: RequestHandler = async (req, res, next) => {
    try {
      const authorization = singleHeader(req, 'authorization')
      if (!authorization || authorization.length < 8 ||
          authorization.slice(0, 7).toLowerCase() !== 'bearer ') denied(res)
      const token = authorization.slice(7)
      if (!tokenPattern.test(token)) denied(res)
      let worker: WorkerIdentity
      try {
        worker = await deps.authenticate(token)
      } catch (error) {
        if (error instanceof HttpError && error.status === 401) res.set('WWW-Authenticate', 'Bearer')
        throw error
      }
      ;(req as AuthedRequest).mediaWorker = worker
      next()
    } catch (error) {
      next(error)
    }
  }

  router.use((_req, res, next) => {
    setPrivateHeaders(res)
    next()
  })

  router.post('/heartbeat', requireWorker, async (req, res, next) => {
    try {
      const input = parseBody(heartbeatSchema, req.body)
      await deps.heartbeat(workerOf(req), input.capacity, input.formats)
      res.status(204).end()
    } catch (error) {
      next(error)
    }
  })

  router.post('/claim', requireWorker, async (req, res, next) => {
    try {
      parseEmptyBody(req.body)
      const job = await deps.claim(workerOf(req))
      res.json({ job: job ?? null })
    } catch (error) {
      next(error)
    }
  })

  router.post('/jobs/:id/renew', requireWorker, parseJobRequest, async (req, res, next) => {
    try {
      parseEmptyBody(req.body)
      const { id, lease } = jobOf(res)
      const expiresAt = await deps.renew(workerOf(req), id, lease)
      if (!(expiresAt instanceof Date) || !Number.isFinite(expiresAt.getTime())) {
        throw new Error('Invalid lease expiry')
      }
      res.json({ expiresAt: expiresAt.toISOString() })
    } catch (error) {
      next(error)
    }
  })

  router.get('/jobs/:id/input', requireWorker, parseJobRequest, async (req, res, next) => {
    try {
      const { id, lease } = jobOf(res)
      await deps.serveInput(req, res, workerOf(req), id, lease)
    } catch (error) {
      next(error)
    }
  })

  router.put('/jobs/:id/result', requireWorker, parseJobRequest, requireResultHeaders, parseResultBody,
    async (req, res, next) => {
      try {
        const data = req.body
        if (!Buffer.isBuffer(data) || data.length === 0 || data.length > MAX_RESULT_BYTES || !isWebp(data)) {
          throw invalidResult()
        }
        const { id, lease } = jobOf(res)
        await deps.publish(workerOf(req), id, lease, data)
        res.status(204).end()
      } catch (error) {
        next(error)
      }
    })

  router.post('/jobs/:id/fail', requireWorker, parseJobRequest, async (req, res, next) => {
    try {
      const input = parseBody(failSchema, req.body)
      const { id, lease } = jobOf(res)
      await deps.fail(workerOf(req), id, lease, input.code)
      res.status(204).end()
    } catch (error) {
      next(error)
    }
  })

  router.use((_req, _res, next) => {
    next(new HttpError(404, 'NOT_FOUND', 'Resource not found.'))
  })

  // Scheduler, input and storage rechecks can also reject a revoked worker.
  router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (error instanceof HttpError && error.status === 401) res.set('WWW-Authenticate', 'Bearer')
    next(error)
  })

  return router
}

export const workerRouter = createWorkerRouter()
