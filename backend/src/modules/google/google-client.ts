import { google } from './google-sdk.js'
import type { ConnectedAccount, ProviderConfig } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { decryptText, encryptText } from '../../utils/crypto.js'

const ZERO_BYTES = 0n
export const googleDriveFolderMimeType = 'application/vnd.google-apps.folder'
export const driveSearchQueryParameter = 'q'
const appFolderName = '9drive'
const tokenRefreshWindowMs = 60_000
const appFolderCacheTtlMs = 300_000
const cacheLimit = 1024
export const googleTokenFallbackTtlMs = 3_600_000

export function hasText(value: string | null | undefined): value is string {
  return value !== undefined && value !== null && value.length > 0
}

type RefreshedGoogleToken = { accessTokenEncrypted: string; tokenExpiresAt: Date }

// WHY: Scope both caches by owner and credential so a reconnect cannot reuse another account's data.
const googleTokenCache = new Map<string, RefreshedGoogleToken>()
const googleTokenRefreshInFlight = new Map<string, Promise<RefreshedGoogleToken | null>>()
const googleAppFolderCache = new Map<string, { folderId: string; expiresAt: number }>()
const googleAppFolderInFlight = new Map<string, Promise<string>>()

function cacheEntry<Value>(cache: Map<string, Value>, entry: { scope: string; value: Value }) {
  cache.delete(entry.scope)
  if (cache.size >= cacheLimit) {
    const oldest = cache.keys().next()
    if (!oldest.done) cache.delete(oldest.value)
  }
  cache.set(entry.scope, entry.value)
}

function googleCredentialScope(account: ConnectedAccount) {
  return JSON.stringify([
    account.userId,
    account.id,
    account.providerConfigId,
    account.providerAccountId,
    account.refreshTokenEncrypted,
  ])
}

export function createOAuthClient(config: ProviderConfig) {
  return new google.auth.OAuth2(decryptText(config.clientIdEncrypted), decryptText(config.clientSecretEncrypted), config.redirectUri)
}

function isPrismaNotFound(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2025'
}

async function readSupersedingToken(account: ConnectedAccount): Promise<RefreshedGoogleToken> {
  const current = await prisma.connectedAccount.findUnique({
    where: { id: account.id },
    select: { userId: true, providerConfigId: true, refreshTokenEncrypted: true, accessTokenEncrypted: true, tokenExpiresAt: true },
  })
  if (!current || current.userId !== account.userId || current.providerConfigId !== account.providerConfigId
      || current.refreshTokenEncrypted !== account.refreshTokenEncrypted
      || !hasText(current.accessTokenEncrypted) || !current.tokenExpiresAt
      || current.tokenExpiresAt.getTime() <= Date.now() + tokenRefreshWindowMs) {
    throw new Error('Google account credentials changed during token refresh.')
  }
  return { accessTokenEncrypted: current.accessTokenEncrypted, tokenExpiresAt: current.tokenExpiresAt }
}

async function saveGoogleToken(account: ConnectedAccount, data: RefreshedGoogleToken) {
  try {
    // WHY: A reconnect or another worker's refresh must win over a stale refresh response.
    await prisma.connectedAccount.update({
      where: {
        id: account.id, userId: account.userId, providerConfigId: account.providerConfigId,
        refreshTokenEncrypted: account.refreshTokenEncrypted, accessTokenEncrypted: account.accessTokenEncrypted,
        tokenExpiresAt: account.tokenExpiresAt,
      }, data,
    })
    return data
  } catch (error) {
    if (!isPrismaNotFound(error)) throw error
    return await readSupersedingToken(account)
  }
}

type RefreshRequest = { client: ReturnType<typeof createOAuthClient>; account: ConnectedAccount }

async function refreshGoogleToken({ account, client }: RefreshRequest, scope: string) {
  const { credentials } = await client.refreshAccessToken()
  if (!hasText(credentials.access_token)) return null
  const saved = await saveGoogleToken(account, {
    accessTokenEncrypted: encryptText(credentials.access_token),
    tokenExpiresAt: new Date(credentials.expiry_date ?? Date.now() + googleTokenFallbackTtlMs),
  })
  for (const [key, cached] of googleTokenCache) {
    if (cached.tokenExpiresAt.getTime() <= Date.now()) googleTokenCache.delete(key)
  }
  cacheEntry(googleTokenCache, { scope, value: saved })
  return saved
}

async function freshToken(request: RefreshRequest, expiresAt: number) {
  const scope = googleCredentialScope(request.account)
  const cached = googleTokenCache.get(scope)
  // WHY: A caller can still hold the account snapshot that preceded the last refresh.
  if (cached && cached.tokenExpiresAt.getTime() > Math.max(Date.now() + tokenRefreshWindowMs, expiresAt)) return cached
  googleTokenCache.delete(scope)
  const pending = googleTokenRefreshInFlight.get(scope)
  if (pending) return await pending
  const refresh = refreshGoogleToken(request, scope)
  googleTokenRefreshInFlight.set(scope, refresh)
  try {
    return await refresh
  } finally {
    if (googleTokenRefreshInFlight.get(scope) === refresh) googleTokenRefreshInFlight.delete(scope)
  }
}

export async function getAuthedGoogleClient(account: ConnectedAccount) {
  if (!hasText(account.accessTokenEncrypted) || !hasText(account.refreshTokenEncrypted) || !account.tokenExpiresAt) {
    throw new Error('Google account tokens are missing.')
  }
  if (!hasText(account.providerConfigId)) throw new Error('Google provider config is missing.')
  const config = await prisma.providerConfig.findUniqueOrThrow({ where: { id: account.providerConfigId } })
  const client = createOAuthClient(config)
  const refreshToken = decryptText(account.refreshTokenEncrypted)
  function setCredentials(token: RefreshedGoogleToken) {
    client.setCredentials({
      access_token: decryptText(token.accessTokenEncrypted), refresh_token: refreshToken,
      expiry_date: token.tokenExpiresAt.getTime(),
    })
  }
  setCredentials({ accessTokenEncrypted: account.accessTokenEncrypted, tokenExpiresAt: account.tokenExpiresAt })
  const expiresAt = account.tokenExpiresAt.getTime()
  if (expiresAt < Date.now() + tokenRefreshWindowMs) {
    const refreshed = await freshToken({ account, client }, expiresAt)
    if (refreshed) setCredentials(refreshed)
  }
  return client
}

function quotaBytes(bytes: string | null | undefined) {
  return hasText(bytes) ? BigInt(bytes) : null
}

export async function syncGoogleQuota(accountId: string) {
  const account = await prisma.connectedAccount.findUniqueOrThrow({ where: { id: accountId } })
  const auth = await getAuthedGoogleClient(account)
  const drive = google.drive({ version: 'v3', auth })
  const about = await drive.about.get({ fields: 'storageQuota,user' })
  const quota = about.data.storageQuota
  const totalBytes = quotaBytes(quota?.limit)
  const usedBytes = quotaBytes(quota?.usage) ?? ZERO_BYTES
  const data = {
    totalBytes, usedBytes,
    availableBytes: totalBytes === null ? null : totalBytes - usedBytes,
    trashBytes: quotaBytes(quota?.usageInDriveTrash),
    lastSyncedAt: new Date(),
  }
  return await prisma.storageAccount.upsert({
    where: { connectedAccountId: accountId },
    create: { connectedAccountId: accountId, ...data },
    update: data,
  })
}

function escapeDriveQueryValue(value: string) {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

export async function ensureGoogleAppFolder(account: ConnectedAccount, explicitParentId?: string | null) {
  if (hasText(explicitParentId)) return explicitParentId

  const scope = googleCredentialScope(account)
  const cached = googleAppFolderCache.get(scope)
  if (cached) {
    if (cached.expiresAt > Date.now()) return cached.folderId
    googleAppFolderCache.delete(scope)
  }

  let pending = googleAppFolderInFlight.get(scope)
  if (!pending) {
    pending = (async () => {
      try {
        const auth = await getAuthedGoogleClient(account)
        const drive = google.drive({ version: 'v3', auth })
        const queryName = escapeDriveQueryValue(appFolderName)
        const existing = await drive.files.list({
          [driveSearchQueryParameter]: `name = '${queryName}' and mimeType = '${googleDriveFolderMimeType}' and 'root' in parents and trashed = false`,
          spaces: 'drive',
          fields: 'files(id,name)',
          pageSize: 1,
        })
        const folderId = existing.data.files?.[0]?.id ?? (await drive.files.create({
          requestBody: { name: appFolderName, mimeType: googleDriveFolderMimeType, parents: ['root'] },
          fields: 'id',
        })).data.id

        if (!hasText(folderId)) throw new Error('Failed to create Google Drive app folder.')
        cacheEntry(googleAppFolderCache, { scope, value: { folderId, expiresAt: Date.now() + appFolderCacheTtlMs } })
        return folderId
      } finally {
        if (googleAppFolderInFlight.get(scope) === pending) googleAppFolderInFlight.delete(scope)
      }
    })()
    googleAppFolderInFlight.set(scope, pending)
  }
  return await pending
}

// WHY: Keep files discoverable by sync when their old Drive folder is no longer tracked.
export async function moveGoogleFileToAppFolder(account: ConnectedAccount, fileId: string) {
  const auth = await getAuthedGoogleClient(account)
  const drive = google.drive({ version: 'v3', auth })
  const appFolderId = await ensureGoogleAppFolder(account)
  const metadata = await drive.files.get({ fileId, fields: 'parents' })
  const parents = metadata.data.parents ?? []
  if (parents.length === 1 && parents[0] === appFolderId) return
  await drive.files.update({ fileId, addParents: parents.includes(appFolderId) ? undefined : appFolderId, removeParents: parents.filter(id => id !== appFolderId).join(',') || undefined, fields: 'id' })
}
