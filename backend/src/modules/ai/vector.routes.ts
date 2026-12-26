import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import {
  requireAdmin,
  requireAuth,
  authenticatedUser,
  type AuthRequest,
} from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { searchSimilar } from './vector-search.js'
import { progress } from './vector-source.js'
import type { VectorConfig } from './vector/types.js'

const MAX_SEARCH_SLOT = 15
const MAX_SEARCH_RESULTS = 100
const policySchema = z.strictObject({ image: z.boolean(), face: z.boolean() })
const searchSchema = z.strictObject({
  jobId: z.uuid(),
  slot: z.number().int().min(0).max(MAX_SEARCH_SLOT),
  limit: z.number().int().min(1).max(MAX_SEARCH_RESULTS),
})
const select = { image: true, face: true } as const

export function vectorRouter(config: VectorConfig) {
  const router = Router()
  router.use(requireAuth, requireAdmin)
  router.get('/status', async (req: AuthRequest, res) => {
    const userId = authenticatedUser(req).id
    const [policy, stats, healthy] = await Promise.all([
      prisma.aiVectorPolicy.findUnique({ where: { userId }, select }),
      progress(config.spaces, userId),
      config.store.collections().then(
        (names) => config.spaces.every((space) => names.includes(space.collection)),
        () => false,
      ),
    ])
    res.json({ healthy, ...stats, policy: policy ?? { image: false, face: false } })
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
