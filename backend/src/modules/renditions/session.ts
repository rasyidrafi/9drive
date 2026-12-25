import { createHmac } from 'node:crypto'
import type { File } from '@prisma/client'
import jwt from 'jsonwebtoken'
import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { sourceVersion } from '../media/version.js'

// Never let a preview capability verify as an API login token (or vice versa).
const signingKey = createHmac('sha256', env.JWT_ACCESS_SECRET).update('9drive:preview:v1').digest()
const audience = 'file-preview'
const unavailable = () => new HttpError(404, 'PREVIEW_NOT_FOUND', 'Preview unavailable.')

export function issuePreview(file: File, sessionId: string) {
  const version = sourceVersion(file)
  const token = jwt.sign({ version, sid: sessionId }, signingKey, {
    audience, algorithm: 'HS256', subject: file.id, expiresIn: '10m',
  })
  return { path: `/files/preview/${token}`, version }
}

export async function resolvePreview(token: string) {
  let claims
  try {
    claims = jwt.verify(token, signingKey, { audience, algorithms: ['HS256'] })
  } catch {
    throw unavailable()
  }
  if (typeof claims === 'string' || !claims.sub || !claims.version || !claims.sid) throw unavailable()
  const file = await prisma.file.findFirst({
    where: {
      id: claims.sub, status: 'active', deletedAt: null, connectedAccount: { status: 'connected' },
      user: { status: 'active', sessions: { some: { id: claims.sid, revokedAt: null, expiresAt: { gt: new Date() } } } },
    },
    include: { connectedAccount: true },
  })
  // Includes owner, provider identity and checksum. Replacement invalidates all old URLs.
  if (!file || sourceVersion(file) !== claims.version) throw unavailable()
  return file
}
