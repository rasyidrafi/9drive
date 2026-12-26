import { HTTP } from '../../utils/http-status.js'
import { Router } from 'express'
import { requireAdmin, requireAuth, authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { policySchema } from './automation-policy.js'
import { readPolicy, replacePolicy } from './automation-service.js'

export const automationRouter = Router()

automationRouter.route('/policy')
  .all(requireAuth, requireAdmin)
  .get(async (req: AuthRequest, res) => {
    res.set('Cache-Control', 'private, no-store')
    res.json(await readPolicy(authenticatedUser(req).id))
  })
  .put(async (req: AuthRequest, res) => {
    res.set('Cache-Control', 'private, no-store')
    const parsed = policySchema.safeParse(req.body)
    if (!parsed.success) throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid automation policy.')
    res.json(await replacePolicy(authenticatedUser(req).id, parsed.data))
  })
