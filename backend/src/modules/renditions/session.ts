import { createHmac } from 'node:crypto'
import type { File } from '@prisma/client'
import jwt from 'jsonwebtoken'
import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { sourceVersion } from '../media/version.js'

// WHY: Never let a preview capability verify as an API login token (or vice versa).
const signingKey = createHmac('sha256', env.JWT_ACCESS_SECRET).update('9drive:preview:v1').digest()
const audience = 'file-preview'
const unavailable = () => new HttpError(HTTP.NOT_FOUND, 'PREVIEW_NOT_FOUND', 'Preview unavailable.')

export function issuePreview(file: File, sessionId: string) {
  const version = sourceVersion(file)
  const token = jwt.sign({ version, sid: sessionId }, signingKey, {
    audience,
    algorithm: 'HS256',
    subject: file.id,
    expiresIn: '10m',
  })
  return { path: `/files/preview/${token}`, version }
}

function verifyPreviewToken(token: string): unknown {
  try {
    return jwt.verify(token, signingKey, { audience, algorithms: ['HS256'] })
  } catch {
    throw unavailable()
  }
}

function isNonemptyClaim(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function hasPreviewClaims(
  claims: unknown,
): claims is { sub: string; version: string; sid: string } {
  return (
    typeof claims === 'object' &&
    claims !== null &&
    'sub' in claims &&
    isNonemptyClaim(claims.sub) &&
    'version' in claims &&
    isNonemptyClaim(claims.version) &&
    'sid' in claims &&
    isNonemptyClaim(claims.sid)
  )
}

export async function resolvePreview(token: string) {
  const claims = verifyPreviewToken(token)
  if (!hasPreviewClaims(claims)) throw unavailable()
  const file = await prisma.file.findFirst({
    where: {
      id: claims.sub,
      status: 'active',
      deletedAt: null,
      connectedAccount: { status: 'connected' },
      user: {
        status: 'active',
        sessions: { some: { id: claims.sid, revokedAt: null, expiresAt: { gt: new Date() } } },
      },
    },
    include: { connectedAccount: true },
  })
  // WHY: The source version includes owner, provider identity and checksum; replacement invalidates old URLs.
  if (!file || sourceVersion(file) !== claims.version) throw unavailable()
  return file
}
