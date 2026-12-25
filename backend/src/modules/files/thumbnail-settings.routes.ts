import { Router } from 'express'
import { z } from 'zod'
import type { AuthRequest } from '../../middleware/auth.middleware.js'
import { getThumbnailSettings, putThumbnailSettings } from './thumbnail-settings.js'

// Mounted after the file router's requireAuth middleware.
export const thumbnailSettingsRouter = Router()
thumbnailSettingsRouter.use('/:id/thumbnail-settings', (_req, res, next) => {
  res.set('Cache-Control', 'private, no-store').vary('Authorization')
  next()
})

const bodySchema = z.object({
  x: z.number().finite().min(0).max(1),
  y: z.number().finite().min(0).max(1),
  timestampMs: z.number().finite().min(0).lt(4 * 60 * 60 * 1000).nullable().optional(),
}).strict()

thumbnailSettingsRouter.get('/:id/thumbnail-settings', async (req: AuthRequest, res, next) => {
  try { return res.json(await getThumbnailSettings(String(req.params.id), req.user!.id)) }
  catch (error) { return next(error) }
})

thumbnailSettingsRouter.put('/:id/thumbnail-settings', async (req: AuthRequest, res, next) => {
  try { return res.json(await putThumbnailSettings(String(req.params.id), req.user!.id, bodySchema.parse(req.body))) }
  catch (error) { return next(error) }
})
