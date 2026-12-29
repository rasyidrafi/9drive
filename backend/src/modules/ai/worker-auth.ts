import { randomBytes, timingSafeEqual } from 'node:crypto'
import { requestCallback } from '../../middleware/express-callback.js'
import { Prisma, type RegisteredWorker } from '@prisma/client'
import { Router, type Request, type RequestHandler, type Response } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { mediaGrants } from '../media/types.js'
import { tokenHash } from '../workers/runtime.js'
import { allowsExecutor } from '../workers/executor-mode.js'
import { AI_SCHEMA_VERSION } from '../workers/v2.discovery.js'
import { isBuiltinAiWorker, managedLocalGrant } from './routing.js'
import { approvedGrantsSchema, enrollmentGrantsSchema, matchesEnrollment } from './enrollment.js'
import { grantsSchema } from './tasks.js'

export { tokenHash } from '../workers/runtime.js'

// WHY: An Express request has no worker identity until its live session has been checked.
const authenticatedWorkers = new WeakMap<Request, RegisteredWorker>()

export function authenticatedWorker(req: Request): RegisteredWorker {
  const worker = authenticatedWorkers.get(req)
  if (!worker) rejectAuthentication()
  return worker
}

const SESSION_TTL_MS = 900_000
const TOKEN_BYTES = 32
const BEARER_PREFIX = 'bearer '
const owner = { status: 'active', role: 'admin' }
const active = { status: 'active', user: owner }
const pending = { status: 'pending', user: owner }

export function issueToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url')
}

function isToken(raw: string): boolean {
  // WHY: Canonical unpadded base64url has two zero pad bits and no trailing newline.
  return /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048](?![\s\S])/.test(raw)
}

const registerSchema = z.strictObject({
  enrollmentToken: z.string().refine(isToken),
  protocolVersion: z.literal(2),
  aiSchemaVersion: z.literal(AI_SCHEMA_VERSION),
  grants: grantsSchema,
})

function privateResponse(res: Response) {
  res.set('Cache-Control', 'private, no-store')
  res.vary('Authorization')
}

function rejectAuthentication(res?: Response): never {
  res?.set('WWW-Authenticate', 'Bearer')
  throw new HttpError(HTTP.UNAUTHORIZED, 'WORKER_AUTH_INVALID', 'Worker authentication failed.')
}

function bearerHash(req: Request, res: Response): string {
  if (req.headers['x-ai-schema-version'] !== String(AI_SCHEMA_VERSION)) rejectAuthentication(res)
  // WHY: Node's usual headers view can discard repeated Authorization fields.
  const headers = req.headersDistinct.authorization
  if (headers?.length !== 1 || headers[0].slice(0, BEARER_PREFIX.length).toLowerCase() !== BEARER_PREFIX) {
    rejectAuthentication(res)
  }
  const raw = headers[0].slice(BEARER_PREFIX.length)
  if (!isToken(raw)) rejectAuthentication(res)
  return tokenHash(raw)
}

type WorkerToken = { enrollmentHash: string } | { credentialHash: string } | { sessionHash: string }

function matchesHash(stored: string | null, supplied: string): boolean {
  if (stored == null || supplied === '') return false
  const expected = Buffer.from(stored)
  const actual = Buffer.from(supplied)
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

function matchesToken(row: RegisteredWorker, token: WorkerToken) {
  if ('enrollmentHash' in token) return matchesHash(row.enrollmentHash, token.enrollmentHash)
  if ('credentialHash' in token) return matchesHash(row.credentialHash, token.credentialHash)
  return matchesHash(row.sessionHash, token.sessionHash)
}

function hasWorkerScope(row: RegisteredWorker & { user: typeof owner }, status: string) {
  // WHY: MySQL string comparisons can be case-insensitive.
  return row.status === status && row.user.status === owner.status && row.user.role === owner.role &&
    row.processingGrants == null && row.compressionGrants == null && mediaGrants(row.grants).length === 0
}

async function findWorker(where: Prisma.RegisteredWorkerWhereInput & { status: string } & WorkerToken): Promise<RegisteredWorker | null> {
  const row = await prisma.registeredWorker.findFirst({
    where: { ...where, processingGrants: { equals: Prisma.DbNull }, compressionGrants: { equals: Prisma.DbNull } },
    include: { user: { select: { status: true, role: true } } },
  })
  if (!row || !hasWorkerScope(row, where.status)) return null
  if (!matchesToken(row, where)) return null
  if (row.status === 'active' && !approvedGrantsSchema.safeParse(row.grants).success) return null
  if (row.managedKey != null && managedLocalGrant(row) === undefined) return null
  const { user: _owner, ...worker } = row
  return worker
}

function liveSession(sessionHash: string, now: Date) {
  return { ...active, sessionHash, sessionExpiresAt: { gt: now } }
}

export const requireWorker: RequestHandler = requestCallback(async ([req, res, next]) => {
  privateResponse(res)
  const sessionHash = bearerHash(req, res)
  const worker = await findWorker(liveSession(sessionHash, new Date()))
  if (!worker?.sessionExpiresAt || worker.sessionExpiresAt.getTime() <= Date.now()) rejectAuthentication(res)
  if (!allowsExecutor(isBuiltinAiWorker(worker))) rejectAuthentication(res)
  authenticatedWorkers.set(req, worker)
  next()
})

export const workerAuthRouter = Router()

workerAuthRouter.post('/register', async (req, res) => {
  privateResponse(res)
  const input = registerSchema.safeParse(req.body)
  if (!input.success) throw new HttpError(HTTP.BAD_REQUEST, 'INVALID_WORKER_REGISTRATION', `Invalid worker registration. AI schema version ${AI_SCHEMA_VERSION} is required.`)

  const { enrollmentToken, grants } = input.data
  const enrollmentHash = tokenHash(enrollmentToken)
  const worker = await findWorker({ ...pending, enrollmentHash, enrollmentExpiresAt: { gt: new Date() } })
  if (!worker) rejectAuthentication()
  const allowed = enrollmentGrantsSchema.safeParse(worker.grants)
  if (!allowed.success || !matchesEnrollment(allowed.data, grants)) {
    throw new HttpError(HTTP.BAD_REQUEST, 'WORKER_PROFILE_MISMATCH', 'Worker profile does not match enrollment.')
  }

  const credential = issueToken()
  const now = new Date()
  // WHY: The predicate and hash replacement consume the enrollment atomically.
  const { count } = await prisma.registeredWorker.updateMany({
    where: {
      ...pending, id: worker.id, userId: worker.userId, enrollmentHash,
      processingGrants: { equals: Prisma.DbNull }, compressionGrants: { equals: Prisma.DbNull },
      enrollmentExpiresAt: { gt: now },
    },
    data: {
      status: 'active', grants, credentialHash: tokenHash(credential), lastSeenAt: null,
      enrollmentHash: null, enrollmentExpiresAt: null, sessionHash: null, sessionExpiresAt: null,
    },
  })
  if (count !== 1) rejectAuthentication()
  res.status(HTTP.CREATED).json({ workerId: worker.id, credential })
})

workerAuthRouter.post('/session', async (req, res) => {
  privateResponse(res)
  const credentialHash = bearerHash(req, res)
  const worker = await findWorker({ ...active, credentialHash })
  if (!worker) rejectAuthentication(res)

  const accessToken = issueToken()
  const now = new Date()
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS)
  // WHY: Comparing the previous session hash prevents concurrent exchanges from both winning.
  const { count } = await prisma.registeredWorker.updateMany({
    where: { ...active, id: worker.id, userId: worker.userId, credentialHash, sessionHash: worker.sessionHash,
      processingGrants: { equals: Prisma.DbNull }, compressionGrants: { equals: Prisma.DbNull } },
    data: { sessionHash: tokenHash(accessToken), sessionExpiresAt: expiresAt },
  })
  if (count !== 1) rejectAuthentication(res)
  res.json({ accessToken, expiresAt: expiresAt.toISOString(), workerId: worker.id })
})

const MAX_CPU_PERCENT = 100
const MAX_HOST_ID_LENGTH = 128
const resourcesSchema = z.strictObject({
  cpuPercent: z.number().min(0).max(MAX_CPU_PERCENT).optional(),
  memoryBytes: z.number().int().nonnegative().optional(),
  memoryLimitBytes: z.number().int().nonnegative().optional(),
  gpuMemoryBytes: z.number().int().nonnegative().optional(),
  activeJobs: z.number().int().nonnegative().optional(),
  hostId: z.string().min(1).max(MAX_HOST_ID_LENGTH).optional(),
})

const heartbeatSchema = z.strictObject({
  protocolVersion: z.literal(2),
  aiSchemaVersion: z.literal(AI_SCHEMA_VERSION),
  capabilities: z.strictObject({ resources: resourcesSchema.optional() }),
})

workerAuthRouter.post('/heartbeat', requireWorker, async (req, res) => {
  const heartbeat = heartbeatSchema.safeParse(req.body)
  if (!heartbeat.success) throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', `Invalid worker heartbeat. AI schema version ${AI_SCHEMA_VERSION} is required.`)
  const { id, userId, sessionHash } = authenticatedWorker(req)
  if (sessionHash === null || sessionHash === '') rejectAuthentication(res)
  const now = new Date()
  const { count } = await prisma.registeredWorker.updateMany({
    where: { ...liveSession(sessionHash, now), id, userId, processingGrants: { equals: Prisma.DbNull }, compressionGrants: { equals: Prisma.DbNull } },
    data: { lastSeenAt: now, aiResources: heartbeat.data.capabilities.resources ?? Prisma.DbNull },
  })
  if (count !== 1) rejectAuthentication(res)
  res.json({ status: 'active' })
})
