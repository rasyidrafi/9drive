import { Router, json } from 'express'
import { requestCallback } from '../../middleware/express-callback.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'

const BEARER_PREFIX_LENGTH = 'bearer '.length
function bad(): never { throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid request.') }
function denied(): never { throw new HttpError(HTTP.UNAUTHORIZED, 'PROCESSING_AUTH', 'Processing worker authentication failed.') }

// WHY: This router is mounted only on the dedicated loopback TLS listener.
export function directWorkerAuth(authorize: (token: string) => Promise<void>): Router {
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
  return router
}
