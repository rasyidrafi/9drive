import { HTTP } from '../utils/http-status.js'
import { requestCallback } from './express-callback.js'
import type { NextFunction, Request, Response } from 'express'
import { prisma } from '../config/prisma.js'
import { HttpError } from '../utils/http-error.js'
import { verifyAccessToken } from '../utils/jwt.js'

const BEARER_PREFIX = 'Bearer '

export type AuthRequest = Request & {
  user?: { id: string; sessionId: string }
}

export function authenticatedUser(req: AuthRequest) {
  if (!req.user) throw new HttpError(HTTP.UNAUTHORIZED, 'AUTH_REQUIRED', 'Authentication required.')
  return req.user
}

type AuthArgs = [AuthRequest, Response, NextFunction]

export const requireAuth = requestCallback(async ([req, res, next]: AuthArgs) => {
  const header = req.header('Authorization')
  if (!header?.startsWith(BEARER_PREFIX))
    return res.status(HTTP.UNAUTHORIZED).json({ code: 'AUTH_REQUIRED', message: 'Bearer token required.' })
  let payload: ReturnType<typeof verifyAccessToken>
  try {
    payload = verifyAccessToken(header.slice(BEARER_PREFIX.length))
  } catch {
    return res
      .status(HTTP.UNAUTHORIZED)
      .json({ code: 'AUTH_INVALID_TOKEN', message: 'Invalid token.' })
  }
  const session = await prisma.userSession.findUnique({ where: { id: payload.sid, userId: payload.sub },
    select: { expiresAt: true, revokedAt: true } })
  if (!session || session.revokedAt || session.expiresAt <= new Date())
    return res.status(HTTP.UNAUTHORIZED).json({ code: 'AUTH_SESSION_EXPIRED', message: 'Session expired.' })
  req.user = { id: payload.sub, sessionId: payload.sid }
  return next()
})

// WHY: Use after requireAuth. Instance-wide settings and maintenance actions are admin-only.
export const requireAdmin = requestCallback(async ([req, res, next]: AuthArgs) => {
  try {
    const user = req.user
      ? await prisma.user.findUnique({
          where: { id: req.user.id },
          select: { role: true, status: true },
        })
      : null
    if (user?.status !== 'active' || user.role !== 'admin')
      return res
        .status(HTTP.FORBIDDEN)
        .json({ code: 'ADMIN_REQUIRED', message: 'Administrator access required.' })
    return next()
  } catch (error) {
    return next(error)
  }
})

export const requireActiveOwner = requestCallback(async ([req, res, next]: AuthArgs) => {
  const userId = req.user?.id
  const user =
    userId != null && userId !== ''
      ? await prisma.user.findUnique({ where: { id: userId }, select: { status: true } })
      : null
  if (user?.status !== 'active') {
    res.status(HTTP.FORBIDDEN).json({ code: 'OWNER_INACTIVE', message: 'Active account required.' })
    return
  }
  next()
})
