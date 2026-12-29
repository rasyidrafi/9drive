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
const previewAudience = 'file-preview'
const attachmentAudience = 'file-original-attachment'
const unavailable = () => new HttpError(HTTP.NOT_FOUND, 'PREVIEW_NOT_FOUND', 'Preview unavailable.')

function capabilityVersion(file: File, audience: string): string {
  const version = sourceVersion(file)
  if (audience === previewAudience) return version
  return createHmac('sha256', signingKey).update(JSON.stringify([version, file.contentSha256, file.pendingSha256])).digest('hex')
}

function issueCapability(file: File, { sessionId, audience }: { sessionId: string; audience: string }) {
  const version = capabilityVersion(file, audience)
  const token = jwt.sign({ version, sid: sessionId }, signingKey, {
    audience,
    algorithm: 'HS256',
    subject: file.id,
    expiresIn: '10m',
  })
  return { token, version }
}

export function issuePreview(file: File, sessionId: string) {
  const { token, version } = issueCapability(file, { sessionId, audience: previewAudience })
  return { path: `/files/preview/${token}`, version }
}

export function issueOriginalAttachment(file: File, sessionId: string) {
  const { token } = issueCapability(file, { sessionId, audience: attachmentAudience })
  return { path: `/files/original-attachment/${token}` }
}

function verifyCapabilityToken(token: string, audience: string): unknown {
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

async function resolveCapability(token: string, audience: string) {
  const claims = verifyCapabilityToken(token, audience)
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
  if (!file || capabilityVersion(file, audience) !== claims.version) throw unavailable()
  return file
}

export async function resolvePreview(token: string) {
  return await resolveCapability(token, previewAudience)
}

export async function resolveOriginalAttachment(token: string) {
  return await resolveCapability(token, attachmentAudience)
}
