import type { RequestHandler } from 'express'
import { requestCallback } from './express-callback.js'

type PrivateResponseOptions = {
  vary?: readonly string[]
  nosniff?: boolean
}

// WHY: Apply before authentication so errors cannot become cacheable. Preserve CORS Vary fields.
export function privateResponse({
  vary = [],
  nosniff = false,
}: PrivateResponseOptions = {}): RequestHandler {
  return requestCallback(([, res, next]) => {
    res.set('Cache-Control', 'private, no-store')
    if (nosniff) res.set('X-Content-Type-Options', 'nosniff')
    for (const field of vary) res.vary(field)
    next()
  })
}
