import { type Response, Router } from 'express'
import { z } from 'zod'
import { authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { getThumbnailSettings, putThumbnailSettings } from './thumbnail-settings.js'

// WHY: Mounted after requireAuth; no-store headers must apply before validation or lookup errors.
export const thumbnailSettingsRouter = Router()

const MAX_FRAME_TIMESTAMP_HOURS = 4
const MS_PER_HOUR = 3_600_000
const MAX_FRAME_TIMESTAMP_MS = MAX_FRAME_TIMESTAMP_HOURS * MS_PER_HOUR

const bodySchema = z.object({
  ['x']: z.number().finite().min(0).max(1),
  ['y']: z.number().finite().min(0).max(1),
  timestampMs: z.number().finite().min(0).lt(MAX_FRAME_TIMESTAMP_MS).nullable().optional(),
}).strict()

function setNoStore(res: Response) {
  res.set('Cache-Control', 'private, no-store').vary('Authorization')
}

thumbnailSettingsRouter.get('/:id/thumbnail-settings', async (req: AuthRequest, res) => {
  setNoStore(res)
  return res.json(await getThumbnailSettings(String(req.params.id), authenticatedUser(req).id))
})

thumbnailSettingsRouter.put('/:id/thumbnail-settings', async (req: AuthRequest, res) => {
  setNoStore(res)
  const input = bodySchema.parse(req.body)
  return res.json(await putThumbnailSettings({ id: String(req.params.id), userId: authenticatedUser(req).id, input }))
})
