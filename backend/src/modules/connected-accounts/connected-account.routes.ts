import { HTTP } from '../../utils/http-status.js'
import type { Prisma, StorageAccount } from '@prisma/client'
import { Router } from 'express'
import { z } from 'zod'
import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { type AuthRequest, authenticatedUser, requireAuth } from '../../middleware/auth.middleware.js'
import { encryptText, hashToken, randomToken } from '../../utils/crypto.js'
import { HttpError } from '../../utils/http-error.js'
import { googleCallbackQuerySchema, googleScopes, handleGoogleCallback, OAUTH_STATE_TTL_MS } from '../google/oauth-callback.js'
import { createOAuthClient, syncGoogleQuota } from '../google/google.service.js'
import { getGlobalGoogleConfig } from '../google/google-config.js'
import { measureS3Quota, probeS3Etag, syncS3Quota, testS3Connection } from '../s3/s3.service.js'

export const connectedAccountRouter = Router()

const MAX_S3_TEXT_LENGTH = 191

const s3ConnectSchema = z.object({
  name: z.string().trim().min(1).max(MAX_S3_TEXT_LENGTH),
  bucket: z.string().trim().min(1).max(MAX_S3_TEXT_LENGTH),
  region: z.string().trim().min(1).max(MAX_S3_TEXT_LENGTH),
  endpoint: z.string().url().optional().or(z.literal('')),
  accessKeyId: z.string().min(1),
  secretAccessKey: z.string().min(1),
  forcePathStyle: z.boolean().optional(),
  etagMode: z.enum(['auto', 'strong', 'dated']).optional(),
  quotaBytes: z.string().regex(/^\d+$/).optional().nullable(),
})

const publicAccountSelect = {
  id: true,
  provider: true,
  email: true,
  displayName: true,
  avatarUrl: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  storageAccount: true,
  s3StorageConfig: { select: { etagMode: true, etagProbeAt: true } },
} satisfies Prisma.ConnectedAccountSelect

const badRequest = (code: string, message: string) => new HttpError(HTTP.BAD_REQUEST, code, message)

function serializeQuota(quota: StorageAccount) {
  return { ...quota, totalBytes: quota.totalBytes?.toString() ?? null, usedBytes: quota.usedBytes.toString(), availableBytes: quota.availableBytes?.toString() ?? null, trashBytes: quota.trashBytes?.toString() ?? null }
}

function serializeAccount({ storageAccount, ...account }: Prisma.ConnectedAccountGetPayload<{ select: typeof publicAccountSelect }>) {
  return { ...account, storageAccount: storageAccount ? serializeQuota(storageAccount) : null }
}

async function syncQuotaForAccount(account: { id: string; provider: string }) {
  if (account.provider === 's3') return await syncS3Quota(account.id)
  return await syncGoogleQuota(account.id)
}

function findConnectedAccounts(userId: string) {
  return prisma.connectedAccount.findMany({ where: { userId, status: 'connected' }, select: publicAccountSelect, orderBy: { createdAt: 'desc' } })
}

connectedAccountRouter.get('/', requireAuth, async (req: AuthRequest, res) => {
  const userId = authenticatedUser(req).id
  const accounts = await findConnectedAccounts(userId)
  const missingQuota = accounts.filter((account) => !(account.storageAccount?.lastSyncedAt instanceof Date))
  for (const account of missingQuota) await syncQuotaForAccount(account).catch(() => undefined)
  const syncedAccounts = missingQuota.length > 0 ? await findConnectedAccounts(userId) : accounts
  res.json({ accounts: syncedAccounts.map(serializeAccount) })
})

async function createGoogleConnectUrl(req: AuthRequest) {
  const query = z.object({ providerConfigId: z.string().min(1).optional() }).parse(req.query)
  const userId = authenticatedUser(req).id
  const config = query.providerConfigId === undefined
    ? await getGlobalGoogleConfig()
    : await prisma.providerConfig.findFirstOrThrow({ where: { id: query.providerConfigId, OR: [{ userId }, { userId: null }], provider: 'google_drive', status: 'active' } })
  const state = randomToken()
  await prisma.oauthState.create({ data: { userId, providerConfigId: config.id, flow: 'connect', stateHash: hashToken(state), expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS) } })
  return createOAuthClient(config).generateAuthUrl({ access_type: 'offline', prompt: 'consent', include_granted_scopes: true, scope: googleScopes.parse(config.scopes), state })
}

function buildS3Connect(body: z.infer<typeof s3ConnectSchema>) {
  const endpoint = body.endpoint === undefined || body.endpoint === '' ? null : body.endpoint
  const providerAccountId = `${body.bucket}:${endpoint ?? body.region}`
  const quotaText = body.quotaBytes ?? null
  const config = {
    name: body.name,
    bucket: body.bucket,
    region: body.region,
    endpoint,
    accessKeyIdEncrypted: encryptText(body.accessKeyId),
    secretAccessKeyEncrypted: encryptText(body.secretAccessKey),
    forcePathStyle: body.forcePathStyle ?? endpoint !== null,
    quotaBytes: quotaText === null ? null : BigInt(quotaText),
    status: 'active',
  }
  return { config, providerAccountId }
}

// WHY: Both probes must succeed before replacing an existing account's credentials, so a failed check never overwrites working credentials with unusable ones.
// WHY: The ETag probe writes one tiny object; its failure (for example read-only credentials) leaves the mode at auto instead of blocking the connect.
async function probeS3(config: ReturnType<typeof buildS3Connect>['config']) {
  try {
    await testS3Connection(config)
    const quota = await measureS3Quota(config)
    const probed = await probeS3Etag(config).catch(() => null)
    return { quota, probedMode: probed?.etagMode ?? null, probedAt: probed?.etagProbeAt ?? null }
  } catch {
    throw badRequest('S3_CONNECTION_FAILED', 'Could not connect to the S3 bucket. Check the endpoint, bucket, region and credentials.')
  }
}

async function persistS3Account(input: { body: z.infer<typeof s3ConnectSchema>; config: ReturnType<typeof buildS3Connect>['config']; providerAccountId: string; quota: Awaited<ReturnType<typeof measureS3Quota>>; userId: string }) {
  const { body, config, providerAccountId, quota, userId } = input
  // WHY: S3 uses its own storage config, not an OAuth provider config.
  const accountData = {
    providerConfigId: null, email: `${body.bucket} (S3)`, displayName: body.name,
    accessTokenEncrypted: null, refreshTokenEncrypted: null, tokenExpiresAt: null,
    scopes: [], status: 'connected', lastError: null,
  }
  const configCreate = { userId, ...config }
  // WHY: A nested write commits the account, its replacement credentials, and quota together.
  return await prisma.connectedAccount.upsert({
    where: { userId_provider_providerAccountId: { userId, provider: 's3', providerAccountId } },
    create: { ...accountData, userId, provider: 's3', providerAccountId, s3StorageConfig: { create: configCreate }, storageAccount: { create: quota } },
    update: { ...accountData, s3StorageConfig: { upsert: { create: configCreate, update: config } }, storageAccount: { upsert: { create: quota, update: quota } } },
    select: publicAccountSelect,
  })
}

connectedAccountRouter.post('/s3', requireAuth, async (req: AuthRequest, res) => {
  const body = s3ConnectSchema.parse(req.body)
  const userId = authenticatedUser(req).id
  const connect = buildS3Connect(body)
  const { quota, probedMode, probedAt } = await probeS3(connect.config)
  const override = body.etagMode !== undefined && body.etagMode !== 'auto' ? body.etagMode : undefined
  const config = { ...connect.config, etagMode: override ?? probedMode ?? 'auto', etagProbeAt: probedAt }
  const account = await persistS3Account({ body, config, providerAccountId: connect.providerAccountId, quota, userId })
  res.status(HTTP.CREATED).json({ account: serializeAccount(account) })
})

connectedAccountRouter.get('/google/connect-url', requireAuth, async (req: AuthRequest, res) => {
  const url = await createGoogleConnectUrl(req)
  res.json({ url })
})

connectedAccountRouter.get('/google/connect', requireAuth, async (req: AuthRequest, res) => {
  const url = await createGoogleConnectUrl(req)
  res.redirect(url)
})

connectedAccountRouter.get('/google/callback', async (req: AuthRequest, res) => {
  try {
    const query = googleCallbackQuerySchema.parse(req.query)
    res.redirect(await handleGoogleCallback(query, 'connected-accounts'))
  } catch (error) {
    if (error instanceof HttpError) throw error
    console.error('Google OAuth callback failed.')
    res.redirect(`${env.FRONTEND_URL}/google-connected?status=error`)
  }
})

connectedAccountRouter.post('/:id/sync-quota', requireAuth, async (req: AuthRequest, res) => {
  const accountId = String(req.params.id)
  const account = await prisma.connectedAccount.findFirstOrThrow({ where: { id: accountId, userId: authenticatedUser(req).id } })
  const quota = await syncQuotaForAccount(account)
  res.json({ quota: serializeQuota(quota) })
})

connectedAccountRouter.delete('/:id', requireAuth, async (req: AuthRequest, res) => {
  const accountId = String(req.params.id)
  await prisma.connectedAccount.updateMany({ where: { id: accountId, userId: authenticatedUser(req).id }, data: { status: 'disconnected' } })
  res.json({ status: 'ok' })
})
