import { HTTP } from '../../utils/http-status.js'
import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import {
  type AuthRequest,
  authenticatedUser,
  requireAuth,
} from '../../middleware/auth.middleware.js'
import { encryptText } from '../../utils/crypto.js'

export const providerConfigRouter = Router()
providerConfigRouter.use(requireAuth)


const schema = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  redirectUri: z.string().url(),
  scopes: z.array(z.string()).min(1),
})

providerConfigRouter.post(
  '/google',
  async (req: AuthRequest, res) => {
    const body = schema.parse(req.body)
    const config = await prisma.providerConfig.create({
      data: {
        userId: authenticatedUser(req).id,
        provider: 'google_drive',
        clientIdEncrypted: encryptText(body.clientId),
        clientSecretEncrypted: encryptText(body.clientSecret),
        redirectUri: body.redirectUri,
        scopes: body.scopes,
      },
    })
    res.status(HTTP.CREATED).json({
      id: config.id,
      provider: config.provider,
      redirectUri: config.redirectUri,
      scopes: config.scopes,
      status: config.status,
    })
  },
)

providerConfigRouter.get(
  '/',
  async (req: AuthRequest, res) => {
    const configs = await prisma.providerConfig.findMany({
      where: { userId: authenticatedUser(req).id },
      select: {
        id: true,
        provider: true,
        redirectUri: true,
        scopes: true,
        status: true,
        createdAt: true,
      },
    })
    res.json({ configs })
  },
)

providerConfigRouter.delete(
  '/:id',
  async (req: AuthRequest, res) => {
    await prisma.providerConfig.deleteMany({
      where: { id: String(req.params.id), userId: authenticatedUser(req).id },
    })
    res.json({ status: 'ok' })
  },
)
