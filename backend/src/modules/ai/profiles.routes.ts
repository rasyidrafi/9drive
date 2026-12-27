import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { authenticatedUser, requireAdmin, requireAuth, type AuthRequest } from '../../middleware/auth.middleware.js'
import { privateResponse } from '../../middleware/private-response.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { profileDiagnostics } from './profile-management-diagnostics.js'
import { eraseOwnerProfile, previewProfileErase, updateOwnerProfile } from './profile-management-lifecycle.js'
import { listOwnerProfiles, ownerProfileStatus } from './profile-management.js'
import type { OwnerProfileKey } from './profile-management-token.js'

const MAX_SCOPE_EPOCH = 2_147_483_647
const MAX_ERASE_TOKEN_LENGTH = 512

const idSchema = z.string().regex(/^[0-9a-f]{64}$/)
const scopeUpdate = z.strictObject({
  disposition: z.enum(['available', 'archived']), scopeEpoch: z.number().int().min(0).max(MAX_SCOPE_EPOCH), retainIndex: z.boolean(),
})
const erasePreview = z.strictObject({})
const erase = z.strictObject({ token: z.string().max(MAX_ERASE_TOKEN_LENGTH).regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/) })

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid AI profile request.')
  return parsed.data
}

function ownerScope(req: AuthRequest): OwnerProfileKey {
  return { userId: authenticatedUser(req).id, profileId: parse(idSchema, req.params.id) }
}

export function profilesRouter(peopleConfigured: boolean) {
  const router = Router()
  router.use('/profiles', privateResponse(), requireAuth, requireAdmin)
  router.get('/profiles', async (req: AuthRequest, res) => {
    res.json(await listOwnerProfiles(authenticatedUser(req).id))
  })
  router.get('/profiles/:id/status', async (req: AuthRequest, res) => {
    const key = ownerScope(req)
    const status = await ownerProfileStatus(key)
    res.json({ ...status, diagnostics: await profileDiagnostics(prisma, { key, status, peopleConfigured }) })
  })
  router.put('/profiles/:id', async (req: AuthRequest, res) => {
    res.json(await updateOwnerProfile(ownerScope(req), parse(scopeUpdate, req.body)))
  })
  router.post('/profiles/:id/erase-preview', async (req: AuthRequest, res) => {
    parse(erasePreview, req.body)
    res.json(await previewProfileErase(ownerScope(req)))
  })
  router.post('/profiles/:id/erase', async (req: AuthRequest, res) => {
    const { token } = parse(erase, req.body)
    res.json(await eraseOwnerProfile(ownerScope(req), token))
  })
  return router
}
