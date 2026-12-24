import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../../config/prisma.js'
import { requireAdmin, requireAuth, type AuthRequest } from '../../../middleware/auth.middleware.js'
import { HttpError } from '../../../utils/http-error.js'
import { searchSimilar } from './search.js'
import { progress } from './source.js'
import type { VectorConfig } from './types.js'

const policySchema = z.strictObject({ image: z.boolean(), face: z.boolean() })
const searchSchema = z.strictObject({
  jobId: z.uuid(), slot: z.number().int().min(0).max(15), limit: z.number().int().min(1).max(100),
})
const select = { image: true, face: true } as const

export function vectorRouter(config: VectorConfig) {
  const router = Router()
  router.use(requireAuth, requireAdmin)
  router.get('/status', async (req: AuthRequest, res) => {
    const userId = req.user!.id
    const [policy, stats, healthy] = await Promise.all([
      prisma.aiVectorPolicy.findUnique({ where: { userId }, select }), progress(config.spaces, userId),
      config.store.collections().then(names => config.spaces.every(s => names.includes(s.collection)), () => false),
    ])
    res.json({ healthy, ...stats, policy: policy ?? { image: false, face: false } })
  })
  router.get('/policy', async (req: AuthRequest, res) => {
    const policy = await prisma.aiVectorPolicy.findUnique({ where: { userId: req.user!.id }, select })
    res.json(policy ?? { image: false, face: false })
  })
  router.put('/policy', async (req: AuthRequest, res) => {
    const userId = req.user!.id
    const input = policySchema.safeParse(req.body)
    if (!input.success) throw new HttpError(400, 'VALIDATION_ERROR', 'Explicit image and face indexing choices are required.')
    res.json(await prisma.aiVectorPolicy.upsert({
      where: { userId }, select, create: { userId, ...input.data }, update: input.data,
    }))
  })
  router.post('/search', async (req: AuthRequest, res) => {
    const input = searchSchema.safeParse(req.body)
    if (!input.success) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid similarity request.')
    res.json(await searchSimilar(config, req.user!.id, input.data))
  })
  return router
}
