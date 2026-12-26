import { z } from 'zod'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'

const CURSOR_VERSION = 1
const fields = { version: 'v', galleryAt: 'g', id: 'i' } as const

export type GalleryCursor = { galleryAt: Date; id: string }

type AttributeOrder = 'largest' | 'smallest' | 'name' | 'name-desc'
const MAX_FILE_ID = 191
const MAX_NAME_UNITS = 510
const MAX_SIGNED_BIGINT = 9223372036854775807n
const attributeCursor = z.object({ id: z.string().min(1).max(MAX_FILE_ID), order: z.string(), value: z.string().max(MAX_NAME_UNITS) })

export function encodeAttributeCursor(row: { id: string; name: string; sizeBytes: bigint }, order: AttributeOrder) {
  const value = order === 'name' || order === 'name-desc' ? row.name : String(row.sizeBytes)
  return Buffer.from(JSON.stringify({ id: row.id, order, value })).toString('base64url')
}

export function decodeAttributeCursor(token: string, order: AttributeOrder) {
  try {
    const payload = attributeCursor.parse(JSON.parse(Buffer.from(token, 'base64url').toString('utf8')))
    if (payload.order !== order) throw new Error('wrong order')
    const { id, value } = payload
    if (order === 'name' || order === 'name-desc') return { id, value }
    if (!/^\d{1,19}$/.test(value) || BigInt(value) > MAX_SIGNED_BIGINT) throw new Error('bad size')
    return { id, value: BigInt(value) }
  } catch {
    throw new HttpError(HTTP.BAD_REQUEST, 'INVALID_CURSOR', 'Invalid cursor.')
  }
}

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
