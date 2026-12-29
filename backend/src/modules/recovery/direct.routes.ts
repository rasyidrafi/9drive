import { directProfiles } from './direct-profiles.js'
import { Router, json, type Request } from 'express'
import { z } from 'zod'
import { requestCallback } from '../../middleware/express-callback.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'

type Part = { number: number; bytes: number; digest: string; total: number; mime: string; outputDigest: string }
export type DirectControlApi = {
  claim(maxInputBytes: number): Promise<object | null>
  renew(lease: string): Promise<unknown>
  part(lease: string, options: Part): Promise<unknown>
  fail(lease: string, capacity: boolean): Promise<unknown>
  complete(lease: string, metadata: unknown): Promise<unknown>
}

const positive = z.number().int().positive().safe()
const MAX_MIME_LENGTH = 128
const BEARER_PREFIX_LENGTH = 'bearer '.length
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const claimSchema = z.strictObject({ recoveryVersion: z.literal(2), profiles: z.array(z.enum(directProfiles)).length(directProfiles.length)
  .refine(profiles => new Set(profiles).size === directProfiles.length), maxInputBytes: positive })
const partSchema = z.strictObject({ number: positive, bytes: positive, digest: hash, total: positive,
  mime: z.string().min(1).max(MAX_MIME_LENGTH), outputDigest: hash })

function bad(): never { throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid request.') }
function denied(): never { throw new HttpError(HTTP.UNAUTHORIZED, 'PROCESSING_AUTH', 'Processing worker authentication failed.') }
function lease(req: Request): string {
  const values = req.headersDistinct['x-recovery-lease']
  if (values?.length !== 1 || !/^[\x21-\x7e]{1,512}$/.test(values[0])) bad()
  return values[0]
}

// WHY: This router is mounted only on the dedicated loopback TLS listener.
export function directRecoveryRouter(control: DirectControlApi, authorize: (token: string) => Promise<void>): Router {
  const router = Router()
  router.use(requestCallback(async ([req, res, next]) => {
    try {
      res.set('Cache-Control', 'no-store')
      const values = req.headersDistinct.authorization
      if (values?.length !== 1 || !/^bearer [\x21-\x7e]{1,512}$/i.test(values[0])) denied()
      await authorize(values[0].slice(BEARER_PREFIX_LENGTH))
      next()
    } catch (error) { next(error) }
  }))
  router.use(requestCallback(([req, _res, next]) => {
    try {
      if ((req.headers['transfer-encoding'] !== undefined || (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')) && !Boolean(req.is('application/json'))) bad()
      next()
    } catch (error) { next(error) }
  }))
  router.use(json({ limit: '16kb', strict: true }))
  router.use(requestCallback(async ([req, _res, next]) => {
    try {
      const values = req.headersDistinct.authorization
      if (values?.length !== 1 || !/^bearer [\x21-\x7e]{1,512}$/i.test(values[0])) denied()
      await authorize(values[0].slice(BEARER_PREFIX_LENGTH))
      next()
    } catch (error) { next(error) }
  }))
  router.post('/claim', requestCallback(async ([req, res, next]) => {
    try {
      const parsed = claimSchema.safeParse(req.body)
      if (!parsed.success) bad()
      const result = await control.claim(parsed.data.maxInputBytes)
      if (result === null) res.status(HTTP.NO_CONTENT).end()
      else res.json(result)
    } catch (error) { next(error) }
  }))
  router.post('/part', requestCallback(async ([req, res, next]) => {
    try {
      const token = lease(req)
      const parsed = partSchema.safeParse(req.body)
      if (!parsed.success) bad()
      res.json(await control.part(token, parsed.data))
    } catch (error) { next(error) }
  }))
  router.post('/complete', requestCallback(async ([req, res, next]) => {
    try {
      const token = lease(req)
      if (req.body === undefined || req.body === null || Array.isArray(req.body) || typeof req.body !== 'object') bad()
      const ticket = await control.complete(token, req.body)
      if (ticket !== undefined) res.status(HTTP.ACCEPTED).json(ticket)
      else res.status(HTTP.NO_CONTENT).end()
    } catch (error) { next(error) }
  }))
  for (const endpoint of ['/renew', '/fail', '/capacity'] as const) {
    router.post(endpoint, requestCallback(async ([req, res, next]) => {
      try {
        const token = lease(req)
        if (endpoint === '/renew') await control.renew(token)
        else await control.fail(token, endpoint === '/capacity')
        res.status(HTTP.NO_CONTENT).end()
      } catch (error) { next(error) }
    }))
  }
  return router
}
