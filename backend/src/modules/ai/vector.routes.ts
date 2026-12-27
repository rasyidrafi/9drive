import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import {
  requireAdmin,
  requireAuth,
  authenticatedUser,
  type AuthRequest,
} from '../../middleware/auth.middleware.js'
import { privateResponse } from '../../middleware/private-response.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { searchSimilar } from './vector-search.js'
import { vectorStatus } from './vector-status.js'
import type { VectorConfig } from './vector/types.js'

const MAX_SEARCH_SLOT = 15
const MAX_SEARCH_RESULTS = 100
const policySchema = z.strictObject({ image: z.boolean(), face: z.boolean() })
const searchSchema = z.strictObject({
  resultId: z.uuid(),
  slot: z.number().int().min(0).max(MAX_SEARCH_SLOT),
  limit: z.number().int().min(1).max(MAX_SEARCH_RESULTS),
})
const select = { image: true, face: true } as const

export function vectorRouter(config: VectorConfig) {
  const router = Router()
  router.use(privateResponse(), requireAuth, requireAdmin)
  router.get('/status', async (req: AuthRequest, res) => {
    res.json(await vectorStatus(config, authenticatedUser(req).id))
  })
  router.post('/profiles/:profileId/retry', async (req: AuthRequest, res) => {
    const userId = authenticatedUser(req).id
    const input = z.string().regex(/^[a-f0-9]{64}$/).safeParse(req.params.profileId)
    if (!input.success) throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid AI profile.')
    const profileId = input.data
    const scope = await prisma.aiOwnerProfile.findUnique({ where: { userId_profileId: { userId, profileId } } })
    const space = config.spaces.find(candidate => candidate.profileId === profileId)
    if (!space || !scope?.retainIndex || scope.disposition === 'erasing')
      throw new HttpError(HTTP.NOT_FOUND, 'AI_VECTOR_SCOPE_NOT_FOUND', 'Vector scope not found.')
    await prisma.aiVectorEntry.updateMany({
      where: { userId, profileId, collection: space.collection, state: { not: 'cleanup' } },
      data: { state: 'pending', syncedAt: null },
    })
    res.status(HTTP.ACCEPTED).json({ profileId, queued: true })
  })
  router.get('/policy', async (req: AuthRequest, res) => {
    const policy = await prisma.aiVectorPolicy.findUnique({
      where: { userId: authenticatedUser(req).id },
      select,
    })
    res.json(policy ?? { image: false, face: false })
  })
  router.put('/policy', async (req: AuthRequest, res) => {
    const userId = authenticatedUser(req).id
    const input = policySchema.safeParse(req.body)
    if (!input.success)
      throw new HttpError(
        HTTP.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Explicit image and face indexing choices are required.',
      )
    res.json(
      await prisma.aiVectorPolicy.upsert({
        where: { userId },
        select,
        create: { userId, ...input.data },
        update: input.data,
      }),
    )
  })
  router.post('/search', async (req: AuthRequest, res) => {
    const input = searchSchema.safeParse(req.body)
    if (!input.success)
      throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid similarity request.')
    res.json(await searchSimilar(config, { userId: authenticatedUser(req).id, input: input.data }))
  })
  return router
}
