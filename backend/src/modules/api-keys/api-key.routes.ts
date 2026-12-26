import { HTTP } from '../../utils/http-status.js'
import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { requireAuth, authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { hashToken, randomToken } from '../../utils/crypto.js'

export const apiKeyRouter = Router()
apiKeyRouter.use(requireAuth)

const apiKeyNameMaxLength = 191
const apiKeySecretTokenBytes = 32
const apiKeyPrefixLength = 16

const createSchema = z.object({ name: z.string().trim().min(1).max(apiKeyNameMaxLength), expiresAt: z.string().datetime().nullable().optional() })
const scopes = ['files:upload']

function serializeApiKey(apiKey: { id: string; name: string; keyPrefix: string; scopes: unknown; status: string; lastUsedAt: Date | null; expiresAt: Date | null; revokedAt: Date | null; createdAt: Date }) {
  return {
    id: apiKey.id,
    name: apiKey.name,
    keyPrefix: apiKey.keyPrefix,
    scopes: Array.isArray(apiKey.scopes) ? apiKey.scopes : [],
    status: apiKey.status,
    lastUsedAt: apiKey.lastUsedAt?.toISOString() ?? null,
    expiresAt: apiKey.expiresAt?.toISOString() ?? null,
    revokedAt: apiKey.revokedAt?.toISOString() ?? null,
    createdAt: apiKey.createdAt.toISOString(),
  }
}

apiKeyRouter.get('/', async (req: AuthRequest, res) => {
  const apiKeys = await prisma.apiKey.findMany({ where: { userId: authenticatedUser(req).id }, orderBy: { createdAt: 'desc' } })
  return res.json({ apiKeys: apiKeys.map(serializeApiKey) })
})

apiKeyRouter.post('/', async (req: AuthRequest, res) => {
  const body = createSchema.parse(req.body)
  const secret = `9d_live_${randomToken(apiKeySecretTokenBytes)}`
  const apiKey = await prisma.apiKey.create({
    data: {
      userId: authenticatedUser(req).id,
      name: body.name,
      keyPrefix: secret.slice(0, apiKeyPrefixLength),
      keyHash: hashToken(secret),
      scopes,
      expiresAt: body.expiresAt !== null && body.expiresAt !== undefined ? new Date(body.expiresAt) : null,
    },
  })
  return res.status(HTTP.CREATED).json({ apiKey: serializeApiKey(apiKey), secret })
})

apiKeyRouter.delete('/:id', async (req: AuthRequest, res) => {
  await prisma.apiKey.updateMany({ where: { id: String(req.params.id), userId: authenticatedUser(req).id, revokedAt: null }, data: { status: 'revoked', revokedAt: new Date() } })
  return res.json({ status: 'ok' })
})
