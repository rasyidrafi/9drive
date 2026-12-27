import { Router } from 'express'
import {
  authenticatedUser,
  requireAdmin,
  requireAuth,
  requireActiveOwner,
  type AuthRequest,
} from '../../middleware/auth.middleware.js'
import { privateResponse } from '../../middleware/private-response.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { recentActivity } from './activity.js'
import { processingAdminRouter } from './processing-admin.routes.js'
import { listWorkerRegistry } from './registry.js'
import { ownerReadiness } from './readiness.js'

const registry = Router()

const protectResponse = privateResponse({ vary: ['Authorization'], nosniff: true })

registry.use('/processing', processingAdminRouter)

registry.get('/', async (req: AuthRequest, res) => {
  const { id: userId } = authenticatedUser(req)
  const registry = await listWorkerRegistry({ userId })
  const readiness = await ownerReadiness({ userId, workers: registry.workers })
  if (req.query.activity === 'recent') {
    res.json({ ...registry, readiness, activity: await recentActivity(userId) })
    return
  }
  res.json({ ...registry, readiness })
})

registry.use(() => {
  throw new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
})

export const workerRegistryRouter = Router()
workerRegistryRouter.use(protectResponse, requireAuth, requireAdmin, registry)

export const ownerWorkerRouter = Router()
ownerWorkerRouter.use(protectResponse, requireAuth, requireActiveOwner, registry)
