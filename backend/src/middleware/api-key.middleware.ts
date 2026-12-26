import { HTTP } from '../utils/http-status.js'
import { requestCallback } from './express-callback.js'
import type { NextFunction, Request, Response } from 'express'
import { prisma } from '../config/prisma.js'
import { hashToken } from '../utils/crypto.js'

const BEARER_PREFIX = 'Bearer '

export type ApiKeyRequest = Request & {
  user?: { id: string; sessionId: string }
  apiKey?: { id: string; scopes: string[] }
}

function normalizeScopes(value: unknown) {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

export function requireApiKey(scope: string) {
  return requestCallback(async ([req, res, next]: [ApiKeyRequest, Response, NextFunction]) => {
    try {
      const header = req.header('Authorization')
      if (!header?.startsWith(BEARER_PREFIX))
        return res
          .status(HTTP.UNAUTHORIZED)
          .json({ code: 'API_KEY_REQUIRED', message: 'API key required.' })
      const rawKey = header.slice(BEARER_PREFIX.length).trim()
      const apiKey = await prisma.apiKey.findUnique({ where: { keyHash: hashToken(rawKey) } })
      if (
        apiKey?.status !== 'active' ||
        apiKey.revokedAt ||
        (apiKey.expiresAt && apiKey.expiresAt <= new Date())
      )
        return res
          .status(HTTP.UNAUTHORIZED)
          .json({ code: 'API_KEY_INVALID', message: 'Invalid API key.' })
      const scopes = normalizeScopes(apiKey.scopes)
      if (!scopes.includes(scope))
        return res
          .status(HTTP.FORBIDDEN)
          .json({ code: 'API_KEY_FORBIDDEN', message: 'API key does not have required scope.' })
      req.user = { id: apiKey.userId, sessionId: `api-key:${apiKey.id}` }
      req.apiKey = { id: apiKey.id, scopes }
      await prisma.apiKey
        .update({ where: { id: apiKey.id }, data: { lastUsedAt: new Date() } })
        .catch(() => undefined)
      return next()
    } catch {
      return res
        .status(HTTP.UNAUTHORIZED)
        .json({ code: 'API_KEY_INVALID', message: 'Invalid API key.' })
    }
  })
}
