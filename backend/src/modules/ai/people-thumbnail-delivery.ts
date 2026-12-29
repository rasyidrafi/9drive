import type { Response } from 'express'
import { HTTP } from '../../utils/http-status.js'

export function deliverPeopleThumbnail(res: Response, image: Buffer | null): void {
  if (image === null) {
    res.status(HTTP.ACCEPTED).end()
    return
  }
  res.type('image/webp').send(image)
}
