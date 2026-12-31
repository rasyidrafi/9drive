import { HTTP } from '../utils/http-status.js'
import { requestCallback } from './express-callback.js'
import type { NextFunction, Request, Response } from 'express'
import { prisma } from '../config/prisma.js'
import { hashToken } from '../utils/crypto.js'

const BEARER_PREFIX = 'Bearer '
const TOUCH_INTERVAL_MS = 300_000
const MAX_USAGE_WRITES = 32
const pendingUsageWrites = new Set<string>()

export type ApiKeyRequest = Request & {
  user?: { id: string; sessionId: string }
  apiKey?: { id: string; scopes: string[] }
}

function normalizeScopes(value: unknown) {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

async function touchUsage({ id, lastUsedAt }: { id: string; lastUsedAt: Date | null }, now: Date) {
  const cutoff = new Date(now.getTime() - TOUCH_INTERVAL_MS)
  if ((lastUsedAt && lastUsedAt > cutoff) || pendingUsageWrites.has(id) || pendingUsageWrites.size >= MAX_USAGE_WRITES) return
  pendingUsageWrites.add(id)
  try {
    await prisma.apiKey.updateMany({
      where: { id, status: 'active', revokedAt: null, OR: [{ lastUsedAt: null }, { lastUsedAt: { lte: cutoff } }] },
      data: { lastUsedAt: now },
    })
  } catch {
    // WHY: Usage tracking is best-effort and never decides authorization.
  } finally {
    pendingUsageWrites.delete(id)
  }
}

export function requireApiKey(scope: string) {
  return requestCallback(async ([req, res, next]: [ApiKeyRequest, Response, NextFunction]) => {
    const header = req.header('Authorization')
    if (!header?.startsWith(BEARER_PREFIX))
      return res.status(HTTP.UNAUTHORIZED).json({ code: 'API_KEY_REQUIRED', message: 'API key required.' })
    const rawKey = header.slice(BEARER_PREFIX.length).trim()
    const apiKey = await prisma.apiKey.findUnique({ where: { keyHash: hashToken(rawKey) },
      select: { id: true, userId: true, status: true, revokedAt: true, expiresAt: true, scopes: true, lastUsedAt: true } })
    const now = new Date()
    if (apiKey?.status !== 'active' || apiKey.revokedAt || (apiKey.expiresAt && apiKey.expiresAt <= now))
      return res.status(HTTP.UNAUTHORIZED).json({ code: 'API_KEY_INVALID', message: 'Invalid API key.' })
    const scopes = normalizeScopes(apiKey.scopes)
    if (!scopes.includes(scope))
      return res.status(HTTP.FORBIDDEN).json({ code: 'API_KEY_FORBIDDEN', message: 'API key does not have required scope.' })
    req.user = { id: apiKey.userId, sessionId: `api-key:${apiKey.id}` }
    req.apiKey = { id: apiKey.id, scopes }
    void touchUsage(apiKey, now)
    return next()
  })
}
