import { readWorkerLease } from '../workers/lease-header.js'
import { HTTP } from '../../utils/http-status.js'
import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import { authenticatedWorker, requireWorker, tokenHash } from './worker-auth.js'
import { leasedFrames } from './input-service.js'

const jobIdSchema = z.uuid()
const maxLeaseTokenLength = 256

function denyNotFound(res: Response): void {
  if (res.headersSent || res.destroyed) return
  res.status(HTTP.NOT_FOUND).json({ code: 'AI_INPUT_NOT_FOUND', message: 'Input not found.' })
}

function parseInputLease(req: Request) {
  const parsed = jobIdSchema.safeParse(req.params.id)
  const token = readWorkerLease(req)
  if (!parsed.success || token == null || token === '' || token.length > maxLeaseTokenLength)
    return null
  return { worker: authenticatedWorker(req), id: parsed.data, leaseHash: tokenHash(token) }
}

async function handler(req: Request, res: Response): Promise<void> {
  const controller = new AbortController()
  const onClose = () => controller.abort()
  res.once('close', onClose)
  if (res.destroyed) controller.abort()
  try {
    const lease = parseInputLease(req)
    if (!lease) return denyNotFound(res)
    const frames = await leasedFrames({ ...lease, signal: controller.signal })
    if (!frames) return denyNotFound(res)
    res.set('Cache-Control', 'private, no-store')
    res.set('X-Content-Type-Options', 'nosniff')
    res.set('Vary', 'Authorization, X-Worker-Lease')
    if (frames.length === 1) res.type('image/webp').send(frames[0].encoded)
    else res.json({ frames: frames.map((frame) => frame.encoded.toString('base64')) })
  } catch (error) {
    if (!controller.signal.aborted)
      throw error instanceof Error
        ? error
        : new Error('Could not read AI job input', { cause: error })
  } finally {
    res.off('close', onClose)
  }
}

export const inputRouter = Router()
inputRouter.get('/jobs/:id/input', requireWorker, handler)
