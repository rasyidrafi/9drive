import { tokenHash } from '../workers/runtime.js'
export { tokenHash } from '../workers/runtime.js'
import { mediaGrants } from '../media/types.js'
import { randomBytes } from 'node:crypto'
import { Prisma, type RegisteredWorker } from '@prisma/client'
import { Router, type Request, type RequestHandler, type Response } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { enrollmentGrantsSchema, matchesEnrollment } from './enrollment.js'
import { grantsSchema } from './tasks.js'

declare global {
  namespace Express {
    interface Request {
      aiWorker: RegisteredWorker
    }
  }
}

const sessionTtlMs = 15 * 60_000
const owner = { status: 'active', role: 'admin' }
const active = { status: 'active', user: owner }
const pending = { status: 'pending', user: owner }

export function issueToken(): string {
  return randomBytes(32).toString('base64url')
}


function isToken(raw: string): boolean {
  // A canonical unpadded base64url encoding of 32 bytes has two zero pad bits.
  return raw.length === 43 && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(raw)
}

const registerSchema = z.strictObject({
  enrollmentToken: z.string().refine(isToken),
  protocolVersion: z.literal(1),
  grants: grantsSchema,
})

function privateResponse(res: Response) {
  res.set('Cache-Control', 'private, no-store')
  res.vary('Authorization')
}

function rejectAuthentication(res?: Response): never {
  res?.set('WWW-Authenticate', 'Bearer')
  throw new HttpError(401, 'WORKER_AUTH_INVALID', 'Worker authentication failed.')
}

function bearerHash(req: Request, res: Response): string {
  // Node's usual headers view can discard repeated Authorization fields.
  const headers = req.headersDistinct.authorization
  if (headers?.length !== 1 || headers[0].slice(0, 7).toLowerCase() !== 'bearer ') {
    rejectAuthentication(res)
  }
  const raw = headers[0].slice(7)
  if (!isToken(raw)) rejectAuthentication(res)
  return tokenHash(raw)
}

async function findWorker(where: Prisma.RegisteredWorkerWhereInput & { status: string }): Promise<RegisteredWorker | null> {
  const row = await prisma.registeredWorker.findFirst({
    where: { ...where, compressionGrants: { equals: Prisma.DbNull } },
    include: { user: { select: { status: true, role: true } } },
  })
  // MySQL string comparisons can be case-insensitive.
  if (!row || row.compressionGrants != null || mediaGrants(row.grants).length || row.status !== where.status || row.user.status !== owner.status || row.user.role !== owner.role) return null
  const { user: _owner, ...worker } = row
  return worker
}

function liveSession(sessionHash: string | null, now: Date) {
  return { ...active, sessionHash, sessionExpiresAt: { gt: now } }
}

export const requireWorker: RequestHandler = async (req, res, next) => {
  privateResponse(res)
  const sessionHash = bearerHash(req, res)
  const worker = await findWorker(liveSession(sessionHash, new Date()))
  if (!worker?.sessionExpiresAt || worker.sessionExpiresAt.getTime() <= Date.now()) rejectAuthentication(res)
  req.aiWorker = worker
  next()
}

export const workerAuthRouter = Router()

workerAuthRouter.post('/register', async (req, res) => {
  privateResponse(res)
  const input = registerSchema.safeParse(req.body)
  if (!input.success) throw new HttpError(400, 'INVALID_WORKER_REGISTRATION', 'Invalid worker registration.')

  const { enrollmentToken, grants } = input.data
  const enrollmentHash = tokenHash(enrollmentToken)
  const worker = await findWorker({ ...pending, enrollmentHash, enrollmentExpiresAt: { gt: new Date() } })
  if (!worker) rejectAuthentication()
  const allowed = enrollmentGrantsSchema.parse(worker.grants)
  if (!matchesEnrollment(allowed, grants)) {
    throw new HttpError(400, 'WORKER_PROFILE_MISMATCH', 'Worker profile does not match enrollment.')
  }

  const credential = issueToken()
  const now = new Date()
  // The predicate and hash replacement are one compare-and-set: exactly one
  // request can consume an enrollment, even if several finish the read above.
  const { count } = await prisma.registeredWorker.updateMany({
    where: {
      ...pending, id: worker.id, userId: worker.userId, enrollmentHash,
      compressionGrants: { equals: Prisma.DbNull },
      enrollmentExpiresAt: { gt: now },
    },
    data: {
      status: 'active', grants, credentialHash: tokenHash(credential), lastSeenAt: now,
      enrollmentHash: null, enrollmentExpiresAt: null, sessionHash: null, sessionExpiresAt: null,
    },
  })
  if (count !== 1) rejectAuthentication()
  res.status(201).json({ workerId: worker.id, credential })
})

workerAuthRouter.post('/session', async (req, res) => {
  privateResponse(res)
  const credentialHash = bearerHash(req, res)
  const worker = await findWorker({ ...active, credentialHash })
  if (!worker) rejectAuthentication(res)

  const accessToken = issueToken()
  const now = new Date()
  const expiresAt = new Date(now.getTime() + sessionTtlMs)
  // Compare the previous session hash so concurrent reads cannot both replace
  // that session. Recheck active status and credentials in the write as well.
  const { count } = await prisma.registeredWorker.updateMany({
    where: { ...active, id: worker.id, userId: worker.userId, credentialHash, sessionHash: worker.sessionHash,
      compressionGrants: { equals: Prisma.DbNull } },
    data: { sessionHash: tokenHash(accessToken), sessionExpiresAt: expiresAt, lastSeenAt: now },
  })
  if (count !== 1) rejectAuthentication(res)
  res.json({ accessToken, expiresAt: expiresAt.toISOString(), workerId: worker.id })
})

workerAuthRouter.post('/heartbeat', requireWorker, async (req, res) => {
  const { id, userId, sessionHash } = req.aiWorker
  const now = new Date()
  const { count } = await prisma.registeredWorker.updateMany({
    where: { ...liveSession(sessionHash, now), id, userId, compressionGrants: { equals: Prisma.DbNull } },
    data: { lastSeenAt: now },
  })
  if (count !== 1) rejectAuthentication(res)
  res.json({ status: 'active' })
})
