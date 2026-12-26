import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'

const CURSOR_VERSION = 1
const fields = { version: 'v', galleryAt: 'g', id: 'i' } as const

export type GalleryCursor = { galleryAt: Date; id: string }

/* WHY: Opaque keyset cursor over the stable (galleryAt, id) ordering. The short payload keys are
   the wire format; issued cursors must keep decoding. */
export function encodeGalleryCursor(row: { galleryAt: Date | string; id: string }): string {
  const galleryAt = row.galleryAt instanceof Date ? row.galleryAt : new Date(row.galleryAt)
  const payload = {
    [fields.version]: CURSOR_VERSION,
    [fields.galleryAt]: galleryAt.toISOString(),
    [fields.id]: row.id,
  }
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

export function decodeGalleryCursor(cursor: string): GalleryCursor {
  try {
    const payload: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (
      typeof payload !== 'object' ||
      payload === null ||
      !(fields.galleryAt in payload) ||
      !(fields.id in payload)
    )
      throw new Error('bad cursor')
    const galleryAtValue = payload[fields.galleryAt]
    const idValue = payload[fields.id]
    if (typeof galleryAtValue !== 'string' || typeof idValue !== 'string' || idValue.length === 0) {
      throw new Error('bad cursor')
    }
    const galleryAt = new Date(galleryAtValue)
    if (Number.isNaN(galleryAt.getTime())) throw new Error('bad cursor')
    return { galleryAt, id: idValue }
  } catch {
    throw new HttpError(HTTP.BAD_REQUEST, 'INVALID_CURSOR', 'Invalid cursor.')
  }
}
