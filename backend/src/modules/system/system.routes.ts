import { Router } from 'express'
import { requireAdmin, requireAuth } from '../../middleware/auth.middleware.js'
import { databaseRouter } from './database.routes.js'
import { googleConfigRouter } from './google-config.routes.js'
import { updateRouter } from './update.routes.js'

export const systemRouter = Router()

systemRouter.use(requireAuth, requireAdmin)
systemRouter.use(updateRouter, googleConfigRouter, databaseRouter)
