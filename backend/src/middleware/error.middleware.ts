import { HTTP } from '../utils/http-status.js'
import { errorCallback } from './express-callback.js'
import { Prisma } from '@prisma/client'
import type { ErrorRequestHandler } from 'express'
import { ZodError } from 'zod'
import { HttpError } from '../utils/http-error.js'
import { recordUnhandledError } from '../modules/operations/operations.tracker.js'

// WHY: Express parsers mark client errors with expose; provider errors may also carry status.
function clientErrorStatus(error: unknown) {
  if (typeof error !== 'object' || error === null) return null
  const { status, expose } = error as { status?: unknown; expose?: unknown }
  return expose === true && typeof status === 'number' && Number.isInteger(status)
    && status >= HTTP.BAD_REQUEST && status < HTTP.INTERNAL_SERVER_ERROR ? status : null
}

function validationMessage(error: ZodError) {
  const issue = error.issues.at(0)
  if (issue === undefined) return 'Invalid request.'
  const field = issue.path.join('.')
  return field === '' ? issue.message : `${field}: ${issue.message}`
}

function expectedError(error: unknown) {
  if (error instanceof HttpError) return { status: error.status, code: error.code, message: error.message }

  if (error instanceof ZodError) return { status: HTTP.BAD_REQUEST, code: 'VALIDATION_ERROR', message: validationMessage(error) }

  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
    return { status: HTTP.NOT_FOUND, code: 'NOT_FOUND', message: 'Resource not found.' }
  }

  const clientStatus = clientErrorStatus(error)
  if (clientStatus !== null) {
    return {
      status: clientStatus,
      code: 'INVALID_REQUEST',
      message: clientStatus === HTTP.CONTENT_TOO_LARGE ? 'Request body is too large.' : 'Invalid request.',
    }
  }
  return null
}

export const errorMiddleware: ErrorRequestHandler = errorCallback(([error, req, res, next]) => {
  if (res.headersSent) return next(error)
  const expected = expectedError(error)
  if (expected !== null) {
    const { status, ...body } = expected
    if (status >= HTTP.INTERNAL_SERVER_ERROR) recordUnhandledError(req, { status, error })
    return res.status(status).json(body)
  }

  // WHY: Raw errors may contain signed URLs or provider data; log only the allowlisted incident.
  recordUnhandledError(req, { status: HTTP.INTERNAL_SERVER_ERROR, error })
  return res.status(HTTP.INTERNAL_SERVER_ERROR).json({ code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error.' })
})
