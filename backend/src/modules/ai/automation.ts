import { Router } from 'express'
import { requireAdmin, requireAuth, type AuthRequest } from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { policySchema } from './automation-policy.js'
import { readPolicy, replacePolicy } from './automation-service.js'

export const automationRouter = Router()

automationRouter.route('/policy')
  .all(requireAuth, requireAdmin, (_req, res, next) => {
    res.set('Cache-Control', 'private, no-store')
    next()
  })
  .get(async (req: AuthRequest, res) => {
    res.json(await readPolicy(req.user!.id))
  })
  .put(async (req: AuthRequest, res) => {
    const parsed = policySchema.safeParse(req.body)
    if (!parsed.success) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid automation policy.')
    res.json(await replacePolicy(req.user!.id, parsed.data))
  })
