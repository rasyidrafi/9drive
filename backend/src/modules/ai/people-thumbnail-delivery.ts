import type { Response } from 'express'
import { HTTP } from '../../utils/http-status.js'

export function deliverPeopleThumbnail(res: Response, url: string | null): void {
  if (url === null) {
    res.status(HTTP.ACCEPTED).end()
    return
  }
  res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' })
  res.status(HTTP.FOUND).set('Location', url).end()
}
