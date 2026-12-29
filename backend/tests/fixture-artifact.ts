import { createHash } from 'node:crypto'
import { processingObjectKey } from '../src/modules/workers/processing-object.js'

export function fixtureReceipt(name: string, data: Buffer, mime = 'image/webp') {
  const digest = createHash('sha256').update(data).digest('hex')
  const key = processingObjectKey({ jobId: '00000000-0000-4000-8000-000000000001', name, digest })
  return { key, bytes: data.length, digest, mime }
}
