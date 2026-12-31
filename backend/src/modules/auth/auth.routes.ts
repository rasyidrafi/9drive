import { HTTP } from '../../utils/http-status.js'
import { Router } from 'express'
import { consumeGoogleHandoff, googleCallbackQuerySchema, googleScopes, handleGoogleCallback, OAUTH_STATE_TTL_MS } from '../google/oauth-callback.js'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { getGlobalGoogleConfig } from '../google/google-config.js'
import { env } from '../../config/env.js'
import { requireAuth, authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { hashPassword, verifyPassword } from '../../utils/password.js'
import { hashToken, randomToken } from '../../utils/crypto.js'
import { signAccessToken } from '../../utils/jwt.js'
import { createOAuthClient } from '../google/google.service.js'
import { createUserWithInviteAcceptance } from '../invites/invite-acceptance.js'
import { isRegistrationOpen, roleForNewUser } from './registration.js'
import { browserRefreshCredentials, isBrowserAuth, sessionResponse } from './browser-session.js'
import { HttpError } from '../../utils/http-error.js'

export const authRouter = Router()

const minPasswordLength = 8
const msPerDay = 86_400_000
const CAPTCHA_TIMEOUT_MS = 5_000

const registerSchema = z.object({ name: z.string().min(2), email: z.string().email(), password: z.string().min(minPasswordLength), captchaToken: z.string().optional() })
const loginSchema = z.object({ email: z.string().email(), password: z.string().min(1) })
const refreshSchema = z.object({ refreshToken: z.string().min(1) })
const googleExchangeSchema = z.object({ token: z.string().min(1) })

async function createSession(userId: string, req: AuthRequest) {
  const refreshToken = randomToken()
  const expiresAt = new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * msPerDay)
  const session = await prisma.userSession.create({
    data: {
      userId,
      refreshTokenHash: hashToken(refreshToken),
      userAgent: req.header('User-Agent'),
      ipAddress: req.ip,
      expiresAt,
    },
  })
  return { accessToken: signAccessToken({ sub: userId, sid: session.id }), refreshToken, sessionId: session.id, expiresAt }
}

async function verifyCaptcha(token: string | undefined) {
  if (env.RECAPTCHA_SECRET_KEY === undefined || env.RECAPTCHA_SECRET_KEY.length === 0) return true
  if (token === undefined || token.length === 0) return false
  const form = new URLSearchParams({ secret: env.RECAPTCHA_SECRET_KEY, response: token })
  try {
    const response = await fetch('https://www.google.com/recaptcha/api/siteverify', {
      method: 'POST', body: form, signal: AbortSignal.timeout(CAPTCHA_TIMEOUT_MS),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('Captcha service unavailable')
    }
    const data = await response.json() as { success?: boolean }
    return data.success === true
  } catch {
    throw new HttpError(HTTP.SERVICE_UNAVAILABLE, 'CAPTCHA_UNAVAILABLE', 'Captcha verification is unavailable. Try again shortly.')
  }
}

authRouter.get('/registration', async (_req, res) => {
  return res.json({ open: await isRegistrationOpen() })
})

authRouter.post('/register', async (req, res) => {
  const browser = isBrowserAuth(req)
  const body = registerSchema.parse(req.body)
  if (!(await isRegistrationOpen())) return res.status(HTTP.FORBIDDEN).json({ code: 'REGISTRATION_DISABLED', message: 'Registration is disabled on this server.' })
  if (!(await verifyCaptcha(body.captchaToken))) return res.status(HTTP.BAD_REQUEST).json({ code: 'CAPTCHA_FAILED', message: 'Captcha verification failed.' })
  const existing = await prisma.user.findUnique({ where: { email: body.email } })
  if (existing !== null) return res.status(HTTP.CONFLICT).json({ code: 'AUTH_EMAIL_TAKEN', message: 'Email already registered.' })
  const user = await createUserWithInviteAcceptance({ name: body.name, email: body.email, passwordHash: await hashPassword(body.password), role: await roleForNewUser() })
  const tokens = await createSession(user.id, req)
  return res.status(HTTP.CREATED).json({ ...sessionResponse({ res, browser, tokens }), user: { id: user.id, name: user.name, email: user.email, role: user.role } })
})

authRouter.post('/login', async (req, res) => {
  const browser = isBrowserAuth(req)
  const body = loginSchema.parse(req.body)
  const user = await prisma.user.findUnique({ where: { email: body.email } })
  if (user === null || !(await verifyPassword(user.passwordHash, body.password))) return res.status(HTTP.UNAUTHORIZED).json({ code: 'AUTH_INVALID_CREDENTIALS', message: 'Invalid email or password.' })
  const tokens = await createSession(user.id, req)
  return res.json({ ...sessionResponse({ res, browser, tokens }), user: { id: user.id, name: user.name, email: user.email, role: user.role } })
})

authRouter.get('/google/url', async (_req, res) => {
  const config = await getGlobalGoogleConfig()
  const state = randomToken()
  await prisma.oauthState.create({ data: { providerConfigId: config.id, flow: 'login', stateHash: hashToken(state), expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS) } })
  const client = createOAuthClient(config)
  const url = client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: true,
    scope: googleScopes.parse(config.scopes),
    state,
  })
  return res.json({ url })
})

authRouter.get('/google/callback', async (req, res) => {
  try {
    const query = googleCallbackQuerySchema.parse(req.query)
    return res.redirect(await handleGoogleCallback(query, 'login'))
  } catch {
    console.error('Google Auth callback failed.')
    return res.redirect(`${env.FRONTEND_URL}/google-auth?status=error`)
  }
})

authRouter.post('/google/exchange', async (req, res) => {
  const browser = isBrowserAuth(req)
  const body = googleExchangeSchema.parse(req.body)
  const handoff = await consumeGoogleHandoff(body.token)
  if (handoff === null) return res.status(HTTP.UNAUTHORIZED).json({ code: 'AUTH_GOOGLE_HANDOFF_INVALID', message: 'Google login session expired.' })
  const tokens = await createSession(handoff.userId, req)
  return res.json({ ...sessionResponse({ res, browser, tokens }), user: { id: handoff.user.id, name: handoff.user.name, email: handoff.user.email, role: handoff.user.role } })
})

authRouter.post('/refresh', async (req, res) => {
  const browser = isBrowserAuth(req)
  const credentials = browser ? browserRefreshCredentials(req) : { ...refreshSchema.parse(req.body), sessionId: undefined }
  if (credentials === null) throw expiredSession()
  const { sessionId, refreshToken } = credentials
  const session = await prisma.userSession.findFirst({ where: {
    ...(sessionId === undefined ? {} : { id: sessionId }),
    refreshTokenHash: hashToken(refreshToken),
    revokedAt: null,
    expiresAt: { gt: new Date() },
  } })
  if (session === null || (sessionId !== undefined && session.id !== sessionId)) throw expiredSession()
  return res.json({ accessToken: signAccessToken({ sub: session.userId, sid: session.id }) })
})

function expiredSession() {
  return new HttpError(HTTP.UNAUTHORIZED, 'AUTH_SESSION_EXPIRED', 'Refresh token expired.')
}

authRouter.post('/logout', requireAuth, async (req: AuthRequest, res) => {
  await prisma.userSession.update({ where: { id: authenticatedUser(req).sessionId }, data: { revokedAt: new Date() } })
  return res.json({ status: 'ok' })
})

authRouter.get('/me', requireAuth, async (req: AuthRequest, res) => {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: authenticatedUser(req).id }, select: { id: true, name: true, email: true, status: true, role: true } })
  return res.json({ user })
})
