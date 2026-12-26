import { HTTP } from '../../utils/http-status.js'
import { type Request, Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { decryptText, encryptText } from '../../utils/crypto.js'

const googleConfigInput = z.object({
  clientId: z.string().trim().min(1),
  clientSecret: z.string().optional(),
  redirectUri: z.union([z.literal(''), z.url({ protocol: /^https?$/ })]).optional(),
})

const globalGoogleConfig = { userId: null, provider: 'google_drive' } as const
const activeGoogleConfig = { ...globalGoogleConfig, status: 'active' } as const
const newestFirst = { createdAt: 'desc' } as const
const scopes = [
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
]

function defaultRedirectUri(req: Request) {
  return `${req.protocol}://${req.get('host')}/connected-accounts/google/callback`
}

export const googleConfigRouter = Router()

googleConfigRouter.get('/google-config', async (req, res) => {
  const config = await prisma.providerConfig.findFirst({
    where: activeGoogleConfig,
    orderBy: newestFirst,
  })
  const redirect = defaultRedirectUri(req)
  if (!config) {
    return res.json({ exists: false, defaultRedirectUri: redirect })
  }

  let clientId = ''
  try {
    clientId = decryptText(config.clientIdEncrypted)
  } catch {
    // WHY: The settings form must still work when the stored ID cannot be decrypted.
  }

  return res.json({
    exists: true,
    clientId,
    redirectUri: config.redirectUri,
    hasSecret: config.clientSecretEncrypted.length > 0,
    defaultRedirectUri: redirect,
  })
})

googleConfigRouter.post('/google-config', async (req, res) => {
  const input = googleConfigInput.safeParse(req.body)
  if (!input.success) {
    const message = input.error.issues.some((issue) => issue.path[0] === 'clientId')
      ? 'Client ID is required.'
      : 'Invalid Google OAuth configuration.'
    return res.status(HTTP.BAD_REQUEST).json({ code: 'BAD_REQUEST', message })
  }

  const { clientId, clientSecret, redirectUri } = input.data
  const config = await prisma.$transaction(async (tx) => {
    let secret = clientSecret
    if (secret === undefined || secret === '') {
      const previous =
        (await tx.providerConfig.findFirst({ where: activeGoogleConfig, orderBy: newestFirst })) ??
        (await tx.providerConfig.findFirst({
          where: { ...globalGoogleConfig, status: 'disabled' },
          orderBy: newestFirst,
        }))
      if (!previous) return null
      try {
        secret = decryptText(previous.clientSecretEncrypted)
      } catch {
        return null
      }
    }
    if (secret === '') return null

    await tx.providerConfig.updateMany({ where: activeGoogleConfig, data: { status: 'disabled' } })
    return await tx.providerConfig.create({
      data: {
        ...activeGoogleConfig,
        clientIdEncrypted: encryptText(clientId),
        clientSecretEncrypted: encryptText(secret),
        redirectUri:
          redirectUri === undefined || redirectUri === '' ? defaultRedirectUri(req) : redirectUri,
        scopes,
      },
    })
  })

  if (!config) {
    return res
      .status(HTTP.BAD_REQUEST)
      .json({ code: 'BAD_REQUEST', message: 'Client Secret is required for first-time setup.' })
  }
  return res.status(HTTP.CREATED).json({
    status: 'success',
    message: 'Global Google OAuth configuration updated successfully.',
    id: config.id,
  })
})
