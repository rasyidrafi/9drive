import { Router, type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import { requireWorker, tokenHash } from './worker-auth.js'
import { leasedFrames } from './input-service.js'

const jobIdSchema = z.uuid()

function denyNotFound(res: Response): void {
  if (res.headersSent || res.destroyed) return
  res.status(404).json({ code: 'AI_INPUT_NOT_FOUND', message: 'Input not found.' })
}

async function handler(req: Request, res: Response, next: NextFunction): Promise<void> {
  const controller = new AbortController()
  const onClose = () => controller.abort()
  res.once('close', onClose)
  if (res.destroyed) controller.abort()
  try {
    const parsed = jobIdSchema.safeParse(req.params.id)
    const leaseToken = req.get('X-Lease-Token')
    if (!parsed.success || !leaseToken || leaseToken.length > 256) return denyNotFound(res)
    const worker = req.aiWorker
    const leaseHash = tokenHash(leaseToken)

    const frames = await leasedFrames(worker, parsed.data, leaseHash, controller.signal)
    if (!frames) return denyNotFound(res)
    res.set('Cache-Control', 'private, no-store')
    res.set('X-Content-Type-Options', 'nosniff')
    res.set('Vary', 'Authorization, X-Lease-Token')
    if (frames.length === 1) res.type('image/webp').send(frames[0])
    else res.json({ frames: frames.map(frame => frame.toString('base64')) })
  } catch (error) {
    if (!controller.signal.aborted) next(error)
  } finally {
    res.off('close', onClose)
  }
}

export const inputRouter = Router()
inputRouter.get('/jobs/:id/input', requireWorker, handler)
