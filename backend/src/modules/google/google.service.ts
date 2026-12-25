import { sourceVersion } from '../media/version.js'
import { google } from 'googleapis'
import type { ConnectedAccount, ProviderConfig } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { decryptText, encryptText } from '../../utils/crypto.js'
import { enqueueInTransaction } from '../media/queue.js'

const googleDriveFolderMimeType = 'application/vnd.google-apps.folder'
const appFolderName = '9drive'

export function createOAuthClient(config: ProviderConfig) {
  return new google.auth.OAuth2(decryptText(config.clientIdEncrypted), decryptText(config.clientSecretEncrypted), config.redirectUri)
}

export async function getAuthedGoogleClient(account: ConnectedAccount) {
  if (!account.accessTokenEncrypted || !account.refreshTokenEncrypted || !account.tokenExpiresAt) throw new Error('Google account tokens are missing.')
  if (!account.providerConfigId) throw new Error('Google provider config is missing.')
  const config = await prisma.providerConfig.findUniqueOrThrow({ where: { id: account.providerConfigId } })
  const client = createOAuthClient(config)
  client.setCredentials({
    access_token: decryptText(account.accessTokenEncrypted),
    refresh_token: decryptText(account.refreshTokenEncrypted),
    expiry_date: account.tokenExpiresAt.getTime(),
  })

  if (account.tokenExpiresAt.getTime() < Date.now() + 60_000) {
    const result = await client.refreshAccessToken()
    const credentials = result.credentials
    if (credentials.access_token) {
      await prisma.connectedAccount.update({
        where: { id: account.id },
        data: {
          accessTokenEncrypted: encryptText(credentials.access_token),
          tokenExpiresAt: new Date(credentials.expiry_date ?? Date.now() + 3600_000),
        },
      })
      client.setCredentials(credentials)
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

export async function ensureGoogleAppFolder(account: ConnectedAccount) {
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
  return folderId
}

// Moves a file out of a Drive folder the app no longer tracks, so sync can still find it.
export async function moveGoogleFileToAppFolder(account: ConnectedAccount, fileId: string) {
  const auth = await getAuthedGoogleClient(account)
  const drive = google.drive({ version: 'v3', auth })
  const appFolderId = await ensureGoogleAppFolder(account)
  const metadata = await drive.files.get({ fileId, fields: 'parents' })
  await drive.files.update({ fileId, addParents: appFolderId, removeParents: metadata.data.parents?.join(','), fields: 'id' })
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

    // Populate a previously unknown checksum without discarding capture dates.
    // Once known, a changed checksum detects same-size content replacements.
    const mediaChanged = existing.mimeType !== driveFile.mimeType || existing.sizeBytes !== driveFile.sizeBytes ||
      (existing.checksum !== null && driveFile.checksum !== null && existing.checksum !== driveFile.checksum)
    const needsUpdate = existing.name !== driveFile.name || mediaChanged || existing.checksum !== driveFile.checksum || existing.status !== 'active' || existing.deletedAt !== null || existing.folderId !== dbFolderId
    if (needsUpdate) {
      await prisma.$transaction(async tx => {
        const file = await tx.file.update({
          where: { id: existing.id, providerFileId: existing.providerFileId, userId },
          data: {
            name: driveFile.name, mimeType: driveFile.mimeType, sizeBytes: driveFile.sizeBytes, checksum: driveFile.checksum,
            status: 'active', deletedAt: null, folderId: dbFolderId,
            ...(mediaChanged ? { mediaIndexedAt: null, capturedAt: null, galleryAt: existing.createdAt } : {}),
          },
        })
        // The file lock fences any publisher still working on the replaced bytes.
        // Drop stale jobs atomically. Reconciliation reclaims unreferenced outputs.
        if (sourceVersion(existing) !== sourceVersion(file)) {
          contentChanged = true
          await tx.mediaJob.deleteMany({ where: { fileId: file.id, userId, sourceVersion: { not: sourceVersion(file) } } })
          await enqueueInTransaction(tx, file, 50)
        } else if (existing.status !== 'active') {
          await enqueueInTransaction(tx, file, 50)
        }
      })
      updated += 1
    }
  }

  const missingActiveIds = existingFiles.filter((file) => file.status === 'active' && !protectedIds.has(file.providerFileId) && !driveFileIds.has(file.providerFileId)).map(({ id, providerFileId }) => ({ id, providerFileId }))
  if (missingActiveIds.length > 0) {
    const result = await prisma.file.updateMany({ where: { OR: missingActiveIds, userId }, data: { status: 'deleted', deletedAt: new Date() } })
    deleted = result.count
  }

  await syncGoogleQuota(account.id).catch(() => undefined)
  return { accountId: account.id, created, updated, deleted, contentChanged }
}
