import { HTTP } from '../../utils/http-status.js'
import { Prisma } from '@prisma/client'
import { google } from './google-sdk.js'
import { z } from 'zod'
import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { encryptText, hashToken, randomToken } from '../../utils/crypto.js'
import { HttpError } from '../../utils/http-error.js'
import { findOrCreateGoogleUser } from '../auth/registration.js'
import { createOAuthClient, googleTokenFallbackTtlMs, hasText, syncGoogleQuota } from './google-client.js'

export const OAUTH_STATE_TTL_MS = 600_000
const HANDOFF_TOKEN_TTL_MS = 300_000
export const googleCallbackQuerySchema = z.object({ code: z.string(), state: z.string() })
export const googleScopes = z.array(z.string())

type StateWithConfig = Prisma.OauthStateGetPayload<{ include: { providerConfig: true } }>
type Identity = { id: string; email: string; name?: string | null; picture?: string | null }
type Tokens = { accessToken: string; refreshToken?: string; expiresAt: Date }
type Flow = { identity: Identity; oauthState: StateWithConfig; tokens: Tokens }

const badRequest = (code: string, message: string) => new HttpError(HTTP.BAD_REQUEST, code, message)

async function loadOAuthState(state: string) {
  const oauthState = await prisma.oauthState.findUniqueOrThrow({ where: { stateHash: hashToken(state) }, include: { providerConfig: true } })
  if (oauthState.usedAt !== null || oauthState.expiresAt <= new Date()) throw badRequest('GOOGLE_OAUTH_STATE_INVALID', 'OAuth state expired.')
  return oauthState
}

async function claimOAuthState(state: StateWithConfig) {
  const now = new Date()
  // WHY: A concurrent callback may have finished while Google was exchanging the code.
  const claim = await prisma.oauthState.updateMany({
    where: {
      id: state.id, flow: state.flow, userId: state.userId, providerConfigId: state.providerConfigId,
      usedAt: null, expiresAt: { gt: now },
    },
    data: { usedAt: now },
  })
  if (claim.count !== 1) throw badRequest('GOOGLE_OAUTH_STATE_INVALID', 'OAuth state expired.')
}

export async function consumeGoogleHandoff(token: string) {
  const now = new Date()
  try {
    return await prisma.authHandoff.update({
      where: { tokenHash: hashToken(token), usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
      include: { user: true },
    })
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') return null
    throw error
  }
}

async function exchangeGoogleCode(input: { code: string; oauthState: StateWithConfig }) {
  const client = createOAuthClient(input.oauthState.providerConfig)
  const tokenResult = await client.getToken(input.code)
  const tokens = tokenResult.tokens
  const accessToken = tokens.access_token
  if (!hasText(accessToken)) throw badRequest('GOOGLE_OAUTH_FAILED', 'Google did not return required tokens.')
  client.setCredentials(tokens)
  const oauth2 = google.oauth2({ version: 'v2', auth: client })
  const profile = await oauth2.userinfo.get()
  const providerAccountId = profile.data.id
  const email = profile.data.email
  if (!hasText(providerAccountId) || !hasText(email)) throw badRequest('GOOGLE_PROFILE_FAILED', 'Google profile missing id or email.')
  return { identity: { id: providerAccountId, email, name: profile.data.name, picture: profile.data.picture }, tokens: { accessToken, refreshToken: tokens.refresh_token ?? undefined, expiresAt: new Date(tokens.expiry_date ?? Date.now() + googleTokenFallbackTtlMs) } }
}

function loginDisplayName(identity: Identity) {
  if (hasText(identity.name)) return identity.name
  const prefix = identity.email.split('@')[0]
  return prefix === '' ? 'Google User' : prefix
}

async function resolveRefreshToken(input: { providerAccountId: string; refreshToken?: string; userId: string }) {
  if (hasText(input.refreshToken)) return encryptText(input.refreshToken)
  const existing = await prisma.connectedAccount.findUnique({ where: { userId_provider_providerAccountId: { userId: input.userId, provider: 'google_drive', providerAccountId: input.providerAccountId } } })
  return existing?.refreshTokenEncrypted ?? null
}

async function upsertGoogleAccount(input: Flow & { refreshTokenEncrypted: string; userId: string }) {
  const { identity, oauthState, refreshTokenEncrypted, tokens, userId } = input
  const accountData = {
    providerConfigId: oauthState.providerConfigId, email: identity.email, displayName: identity.name,
    avatarUrl: identity.picture, accessTokenEncrypted: encryptText(tokens.accessToken), refreshTokenEncrypted,
    tokenExpiresAt: tokens.expiresAt, scopes: googleScopes.parse(oauthState.providerConfig.scopes), status: 'connected',
  }
  return await prisma.connectedAccount.upsert({ where: { userId_provider_providerAccountId: { userId, provider: 'google_drive', providerAccountId: identity.id } }, create: { ...accountData, userId, provider: 'google_drive', providerAccountId: identity.id }, update: accountData })
}

async function completeGoogleLogin(input: Flow) {
  const { identity, oauthState, tokens } = input
  const user = await findOrCreateGoogleUser(identity.email, loginDisplayName(identity))
  if (user === null) return `${env.FRONTEND_URL}/google-auth?status=error&reason=registration_disabled`
  const refreshTokenEncrypted = await resolveRefreshToken({ providerAccountId: identity.id, refreshToken: tokens.refreshToken, userId: user.id })
  if (!hasText(refreshTokenEncrypted)) {
    return `${env.FRONTEND_URL}/google-auth?status=error`
  }
  const account = await upsertGoogleAccount({ identity, oauthState, refreshTokenEncrypted, tokens, userId: user.id })
  await prisma.oauthState.update({ where: { id: oauthState.id }, data: { userId: user.id } })
  await syncGoogleQuota(account.id).catch(() => undefined)
  const handoffToken = randomToken()
  await prisma.authHandoff.create({ data: { userId: user.id, tokenHash: hashToken(handoffToken), expiresAt: new Date(Date.now() + HANDOFF_TOKEN_TTL_MS) } })
  return `${env.FRONTEND_URL}/google-auth?token=${handoffToken}`
}

async function completeGoogleConnect(input: Flow) {
  const { identity, oauthState, tokens } = input
  if (oauthState.flow !== 'connect' || !hasText(oauthState.userId)) throw badRequest('GOOGLE_OAUTH_STATE_INVALID', 'OAuth state expired.')
  const userId = oauthState.userId
  const refreshTokenEncrypted = await resolveRefreshToken({ providerAccountId: identity.id, refreshToken: tokens.refreshToken, userId })
  if (!hasText(refreshTokenEncrypted)) throw badRequest('GOOGLE_OAUTH_FAILED', 'Google did not return required tokens.')
  const account = await upsertGoogleAccount({ identity, oauthState, refreshTokenEncrypted, tokens, userId })
  await syncGoogleQuota(account.id)
  return `${env.FRONTEND_URL}/google-connected?status=success`
}

export async function handleGoogleCallback(query: z.infer<typeof googleCallbackQuerySchema>, endpoint: 'login' | 'connected-accounts') {
  const oauthState = await loadOAuthState(query.state)
  if (endpoint === 'login' && oauthState.flow !== 'login') {
    throw badRequest('GOOGLE_OAUTH_STATE_INVALID', 'Expected a login state.')
  }
  if (oauthState.flow !== 'login' && (oauthState.flow !== 'connect' || !hasText(oauthState.userId))) {
    throw badRequest('GOOGLE_OAUTH_STATE_INVALID', 'Invalid connection state.')
  }
  const exchanged = await exchangeGoogleCode({ code: query.code, oauthState })
  await claimOAuthState(oauthState)
  const input: Flow = { identity: exchanged.identity, oauthState, tokens: exchanged.tokens }
  if (oauthState.flow === 'login') return await completeGoogleLogin(input)
  return await completeGoogleConnect(input)
}
