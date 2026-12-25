import { sourceVersion } from '../media/version.js'
import { google } from 'googleapis'
import { Prisma, type ConnectedAccount, type ProviderConfig } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { decryptText, encryptText } from '../../utils/crypto.js'
import { enqueueInTransaction } from '../media/queue.js'

const googleDriveFolderMimeType = 'application/vnd.google-apps.folder'
const appFolderName = '9drive'
const tokenRefreshWindowMs = 60_000
const appFolderCacheTtlMs = 5 * 60_000

type RefreshedGoogleToken = { accessTokenEncrypted: string; tokenExpiresAt: Date }

// Cache keys include both the owner and the credential identity so refreshed
// tokens and discovered folders can never leak across accounts or reconnects.
const googleTokenCache = new Map<string, RefreshedGoogleToken>()
const googleTokenRefreshInFlight = new Map<string, Promise<RefreshedGoogleToken | null>>()
const googleAppFolderCache = new Map<string, { folderId: string; expiresAt: number }>()
const googleAppFolderInFlight = new Map<string, Promise<string>>()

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
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'P2025'
}

async function refreshGoogleToken(account: ConnectedAccount, client: ReturnType<typeof createOAuthClient>, scope: string) {
  const result = await client.refreshAccessToken()
  const credentials = result.credentials
  if (!credentials.access_token) return null

  const accessTokenEncrypted = encryptText(credentials.access_token)
  const tokenExpiresAt = new Date(credentials.expiry_date ?? Date.now() + 3600_000)
  let saved: RefreshedGoogleToken

  try {
    await prisma.connectedAccount.update({
      // Only persist if neither the owner nor the credential changed while refreshing.
      where: {
        id: account.id,
        userId: account.userId,
        providerConfigId: account.providerConfigId,
        refreshTokenEncrypted: account.refreshTokenEncrypted,
        accessTokenEncrypted: account.accessTokenEncrypted,
        tokenExpiresAt: account.tokenExpiresAt,
      },
      data: { accessTokenEncrypted, tokenExpiresAt },
    })
    saved = { accessTokenEncrypted, tokenExpiresAt }
  } catch (error) {
    if (!isPrismaNotFound(error)) throw error
    const current = await prisma.connectedAccount.findUnique({
      where: { id: account.id },
      select: { userId: true, providerConfigId: true, refreshTokenEncrypted: true, accessTokenEncrypted: true, tokenExpiresAt: true },
    })
    if (!current || current.userId !== account.userId || current.providerConfigId !== account.providerConfigId
        || current.refreshTokenEncrypted !== account.refreshTokenEncrypted
        || !current.accessTokenEncrypted || !current.tokenExpiresAt
        || current.tokenExpiresAt.getTime() <= Date.now() + tokenRefreshWindowMs) {
      throw new Error('Google account credentials changed during token refresh.')
    }
    saved = { accessTokenEncrypted: current.accessTokenEncrypted, tokenExpiresAt: current.tokenExpiresAt }
  }

  for (const [key, cached] of googleTokenCache) {
    if (cached.tokenExpiresAt.getTime() <= Date.now()) googleTokenCache.delete(key)
  }
  googleTokenCache.set(scope, saved)
  return saved
}

export async function getAuthedGoogleClient(account: ConnectedAccount) {
  if (!account.accessTokenEncrypted || !account.refreshTokenEncrypted || !account.tokenExpiresAt) throw new Error('Google account tokens are missing.')
  if (!account.providerConfigId) throw new Error('Google provider config is missing.')
  const config = await prisma.providerConfig.findUniqueOrThrow({ where: { id: account.providerConfigId } })
  const client = createOAuthClient(config)
  const accessTokenEncrypted = account.accessTokenEncrypted
  const refreshToken = decryptText(account.refreshTokenEncrypted)
  const tokenExpiresAt = account.tokenExpiresAt.getTime()
  client.setCredentials({
    access_token: decryptText(accessTokenEncrypted),
    refresh_token: refreshToken,
    expiry_date: tokenExpiresAt,
  })

  if (tokenExpiresAt < Date.now() + tokenRefreshWindowMs) {
    const scope = googleCredentialScope(account)
    const cached = googleTokenCache.get(scope)
    if (cached && cached.tokenExpiresAt.getTime() > Date.now() + tokenRefreshWindowMs && cached.tokenExpiresAt.getTime() > tokenExpiresAt) {
      // A caller may still hold the pre-refresh account snapshot. Reuse the
      // newer token instead of refreshing the same credential again.
      client.setCredentials({
        access_token: decryptText(cached.accessTokenEncrypted),
        refresh_token: refreshToken,
        expiry_date: cached.tokenExpiresAt.getTime(),
      })
      return client
    }
    if (cached) googleTokenCache.delete(scope)

    let pending = googleTokenRefreshInFlight.get(scope)
    if (!pending) {
      pending = (async () => {
        try {
          return await refreshGoogleToken(account, client, scope)
        } finally {
          if (googleTokenRefreshInFlight.get(scope) === pending) googleTokenRefreshInFlight.delete(scope)
        }
      })()
      googleTokenRefreshInFlight.set(scope, pending)
    }

    const refreshed = await pending
    if (refreshed) {
      client.setCredentials({
        access_token: decryptText(refreshed.accessTokenEncrypted),
        refresh_token: refreshToken,
        expiry_date: refreshed.tokenExpiresAt.getTime(),
      })
    }
  }

  return client
}

export async function syncGoogleQuota(accountId: string) {
  const account = await prisma.connectedAccount.findUniqueOrThrow({ where: { id: accountId } })
  const auth = await getAuthedGoogleClient(account)
  const drive = google.drive({ version: 'v3', auth })
  const about = await drive.about.get({ fields: 'storageQuota,user' })
  const quota = about.data.storageQuota
  const total = quota?.limit ? BigInt(quota.limit) : null
  const used = quota?.usage ? BigInt(quota.usage) : 0n
  return prisma.storageAccount.upsert({
    where: { connectedAccountId: accountId },
    create: {
      connectedAccountId: accountId,
      totalBytes: total,
      usedBytes: used,
      availableBytes: total === null ? null : total - used,
      trashBytes: quota?.usageInDriveTrash ? BigInt(quota.usageInDriveTrash) : null,
      lastSyncedAt: new Date(),
    },
    update: {
      totalBytes: total,
      usedBytes: used,
      availableBytes: total === null ? null : total - used,
      trashBytes: quota?.usageInDriveTrash ? BigInt(quota.usageInDriveTrash) : null,
      lastSyncedAt: new Date(),
    },
  })
}

function escapeDriveQueryValue(value: string) {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

export async function ensureGoogleAppFolder(account: ConnectedAccount, explicitParentId?: string | null) {
  // Uploads into an explicit folder do not need the app folder at all.
  if (explicitParentId) return explicitParentId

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
          q: `name = '${queryName}' and mimeType = '${googleDriveFolderMimeType}' and 'root' in parents and trashed = false`,
          spaces: 'drive',
          fields: 'files(id,name)',
          pageSize: 1,
        })
        const folderId = existing.data.files?.[0]?.id ?? (await drive.files.create({
          requestBody: { name: appFolderName, mimeType: googleDriveFolderMimeType, parents: ['root'] },
          fields: 'id',
        })).data.id

        if (!folderId) throw new Error('Failed to create Google Drive app folder.')
        googleAppFolderCache.set(scope, { folderId, expiresAt: Date.now() + appFolderCacheTtlMs })
        return folderId
      } finally {
        if (googleAppFolderInFlight.get(scope) === pending) googleAppFolderInFlight.delete(scope)
      }
    })()
    googleAppFolderInFlight.set(scope, pending)
  }
  return pending
}

// Moves a file out of a Drive folder the app no longer tracks, so sync can still find it.
export async function moveGoogleFileToAppFolder(account: ConnectedAccount, fileId: string) {
  const auth = await getAuthedGoogleClient(account)
  const drive = google.drive({ version: 'v3', auth })
  const appFolderId = await ensureGoogleAppFolder(account)
  const metadata = await drive.files.get({ fileId, fields: 'parents' })
  const parents = metadata.data.parents ?? []
  if (parents.length === 1 && parents[0] === appFolderId) return
  await drive.files.update({ fileId, addParents: parents.includes(appFolderId) ? undefined : appFolderId, removeParents: parents.filter(id => id !== appFolderId).join(',') || undefined, fields: 'id' })
}

export type GoogleAppFolderSyncResult = {
  accountId: string
  created: number
  updated: number
  deleted: number
  contentChanged: boolean
}

type DriveFileMetadata = {
  id: string
  name: string
  mimeType: string
  sizeBytes: bigint
  parentId: string
  checksum: string | null
}

export async function syncGoogleAppFolderFiles(accountId: string, userId: string): Promise<GoogleAppFolderSyncResult> {
  const account = await prisma.connectedAccount.findFirstOrThrow({ where: { id: accountId, userId, provider: 'google_drive', status: 'connected' } })
  const auth = await getAuthedGoogleClient(account)
  const drive = google.drive({ version: 'v3', auth })
  const appFolderId = await ensureGoogleAppFolder(account)

  const userFolders = await prisma.folder.findMany({
    where: { userId, connectedAccountId: account.id, deletedAt: null },
    select: { id: true, providerFolderId: true }
  })
  const parentIds = [
    appFolderId,
    ...userFolders.map((f) => f.providerFolderId).filter((id): id is string => !!id)
  ]

  // Snapshot identities before the provider listing. A replacement during the
  // listing cannot turn a missing old key into a delete of its new pointer.
  const protectedKeys = async () => prisma.compressionObject.findMany({
    where: { accountId, userId }, select: { objectId: true },
  })
  const protectedBefore = await protectedKeys()
  const existingFiles = await prisma.file.findMany({ where: { userId, connectedAccountId: account.id, provider: 'google_drive' } })
  const driveFiles: DriveFileMetadata[] = []
  let pageToken: string | undefined

  const parentsQuery = parentIds.map((id) => `'${id}' in parents`).join(' or ')
  const q = `(${parentsQuery}) and mimeType != '${googleDriveFolderMimeType}' and trashed = false`

  do {
    const response = await drive.files.list({
      q,
      spaces: 'drive',
      fields: 'nextPageToken,files(id,name,mimeType,size,parents,md5Checksum)',
      pageSize: 1000,
      pageToken,
    })
    for (const file of response.data.files ?? []) {
      if (!file.id || !file.name || !file.mimeType) continue
      const parentId = file.parents?.[0] ?? appFolderId
      driveFiles.push({ id: file.id, name: file.name, mimeType: file.mimeType, sizeBytes: BigInt(file.size ?? 0), parentId, checksum: file.md5Checksum ?? null })
    }
    pageToken = response.data.nextPageToken ?? undefined
  } while (pageToken)

  const protectedIds = new Set([...protectedBefore, ...await protectedKeys()].map(o => o.objectId))
  const existingByProviderId = new Map(existingFiles.map((file) => [file.providerFileId, file]))
  const driveFileIds = new Set(driveFiles.map((file) => file.id))
  let created = 0
  let updated = 0
  let deleted = 0
  let contentChanged = false

  const folderIdMap = new Map(userFolders.map((f) => [f.providerFolderId, f.id]))

  for (const driveFile of driveFiles) {
    if (protectedIds.has(driveFile.id)) continue
    const dbFolderId = driveFile.parentId === appFolderId ? null : (folderIdMap.get(driveFile.parentId) ?? null)
    const existing = existingByProviderId.get(driveFile.id)
    if (!existing) {
      await prisma.$transaction(async tx => {
        const file = await tx.file.create({
          data: { userId, connectedAccountId: account.id, provider: 'google_drive', providerFileId: driveFile.id, name: driveFile.name, mimeType: driveFile.mimeType, sizeBytes: driveFile.sizeBytes, checksum: driveFile.checksum, status: 'active', folderId: dbFolderId },
        })
        await enqueueInTransaction(tx, file, 50)
      })
      created += 1
      continue
    }

    // Only a deletion recorded by sync can be cleared by rediscovery. Local
    // trash (including legacy deletions) requires an explicit restore.
    const rediscovered = existing.status === 'deleted' && existing.providerMissing
    if (existing.status !== 'active' && !rediscovered) continue

    // Populate a previously unknown checksum without discarding capture dates.
    // Once known, a changed checksum detects same-size content replacements.
    const mediaChanged = existing.mimeType !== driveFile.mimeType || existing.sizeBytes !== driveFile.sizeBytes ||
      (existing.checksum !== null && driveFile.checksum !== null && existing.checksum !== driveFile.checksum)
    const placementChanged = !existing.localPlacement && existing.folderId !== dbFolderId
    const needsUpdate = existing.name !== driveFile.name || mediaChanged || existing.checksum !== driveFile.checksum || rediscovered || placementChanged
    if (needsUpdate) {
      const changed = await prisma.$transaction(async tx => {
        const file = await tx.file.update({
          where: { id: existing.id, providerFileId: existing.providerFileId, userId, status: existing.status, providerMissing: existing.providerMissing, updatedAt: existing.updatedAt, ...(placementChanged ? { localPlacement: false } : {}) },
          data: {
            name: driveFile.name, mimeType: driveFile.mimeType, sizeBytes: driveFile.sizeBytes, checksum: driveFile.checksum,
            ...(rediscovered ? { status: 'active', deletedAt: null, providerMissing: false } : {}),
            ...(placementChanged ? { folderId: dbFolderId } : {}),
            ...(mediaChanged ? { mediaIndexedAt: null, capturedAt: null, galleryAt: existing.createdAt } : {}),
          },
        }).catch(error => {
          // An intervening trash, move, restore or replacement wins this scan.
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') return null
          throw error
        })
        if (!file) return null
        // The file lock fences any publisher still working on the replaced bytes.
        // Drop stale jobs atomically. Reconciliation reclaims unreferenced outputs.
        const sourceChanged = sourceVersion(existing) !== sourceVersion(file)
        if (sourceChanged) {
          await tx.mediaJob.deleteMany({ where: { fileId: file.id, userId, sourceVersion: { not: sourceVersion(file) } } })
          await enqueueInTransaction(tx, file, 50)
        } else if (rediscovered) {
          await enqueueInTransaction(tx, file, 50)
        }
        return sourceChanged
      })
      if (changed !== null) {
        updated += 1
        contentChanged ||= changed
      }
    }
  }

  const missingActiveIds = existingFiles.filter((file) => file.status === 'active' && !protectedIds.has(file.providerFileId) && !driveFileIds.has(file.providerFileId)).map(({ id, providerFileId, updatedAt }) => ({ id, providerFileId, updatedAt }))
  if (missingActiveIds.length > 0) {
    const result = await prisma.file.updateMany({ where: { OR: missingActiveIds, userId, status: 'active' }, data: { status: 'deleted', deletedAt: new Date(), providerMissing: true } })
    deleted = result.count
  }

  await syncGoogleQuota(account.id).catch(() => undefined)
  return { accountId: account.id, created, updated, deleted, contentChanged }
}
