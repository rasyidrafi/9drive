import type { Request, Response } from 'express'
import { z } from 'zod'
import { env } from '../../config/env.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'

const frontendUrl = new URL(env.FRONTEND_URL)
const secure = frontendUrl.protocol === 'https:'
const cookieName = secure ? '__Host-9drive-refresh' : '9drive-refresh'
const browserRefreshSchema = z.object({ sessionId: z.string().min(1) })

export function isBrowserAuth(req: Request) {
  const marker = req.get('X-9drive-Browser')
  if (marker === undefined) return false
  if (marker !== '1' || req.get('Origin') !== frontendUrl.origin) {
    throw new HttpError(HTTP.FORBIDDEN, 'AUTH_BROWSER_ORIGIN_INVALID', 'Browser authentication request not allowed.')
  }
  return true
}

type SessionTokens = {
  accessToken: string
  refreshToken: string
  sessionId: string
  expiresAt: Date
}

export function sessionResponse({ res, browser, tokens }: { res: Response; browser: boolean; tokens: SessionTokens }) {
  const { accessToken, refreshToken, sessionId, expiresAt } = tokens
  if (!browser) return { accessToken, refreshToken }
  res.cookie(cookieName, refreshToken, { httpOnly: true, sameSite: 'strict', path: '/', secure, expires: expiresAt })
  return { accessToken, sessionId }
}

export function browserRefreshCredentials(req: Request) {
  const body = browserRefreshSchema.safeParse(req.body)
  if (!body.success) return null
  const prefix = `${cookieName}=`
  const matches = req.get('Cookie')?.split(';').map((part) => part.trim()).filter((part) => part.startsWith(prefix))
  if (matches?.length !== 1) return null
  const refreshToken = matches[0]?.slice(prefix.length)
  if (!refreshToken) return null
  return { sessionId: body.data.sessionId, refreshToken }
}
