import { enqueueRecoveryInTransaction, recoveryEnabled, RECOVERY_BACKFILL_PRIORITY } from '../recovery/job.js'
import { type File, Prisma } from '@prisma/client'
import { type drive_v3, google } from './google-sdk.js'
import { prisma } from '../../config/prisma.js'
import { enqueueInTransaction } from '../media/queue.js'
import { sourceVersion } from '../media/version.js'
import { driveSearchQueryParameter, ensureGoogleAppFolder, getAuthedGoogleClient, googleDriveFolderMimeType, hasText, syncGoogleQuota } from './google-client.js'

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

type SyncOwner = { accountId: string; userId: string }
type DriveListing = { appFolderId: string; parentIds: string[] }
type LocatedFile = DriveFileMetadata & { folderId: string | null }

const drivePageSize = 1000
const syncMediaPriority = 50

function metadata(file: drive_v3.Schema$File, appFolderId: string): DriveFileMetadata | null {
  if (!hasText(file.id) || !hasText(file.name) || !hasText(file.mimeType)) return null
  return {
    id: file.id, name: file.name, mimeType: file.mimeType, sizeBytes: BigInt(file.size ?? 0),
    parentId: file.parents?.[0] ?? appFolderId, checksum: file.md5Checksum ?? null,
  }
}

async function listDriveFiles(drive: drive_v3.Drive, listing: DriveListing) {
  const files: DriveFileMetadata[] = []
  const parents = listing.parentIds.map(id => `'${id}' in parents`).join(' or ')
  let pageToken: string | undefined
  do {
    const response = await drive.files.list({
      [driveSearchQueryParameter]: `(${parents}) and mimeType != '${googleDriveFolderMimeType}' and trashed = false`,
      spaces: 'drive', fields: 'nextPageToken,files(id,name,mimeType,size,parents,md5Checksum)',
      pageSize: drivePageSize, pageToken,
    })
    for (const file of response.data.files ?? []) {
      const entry = metadata(file, listing.appFolderId)
      if (entry) files.push(entry)
    }
    pageToken = response.data.nextPageToken ?? undefined
  } while (hasText(pageToken))
  return files
}

function fileProperties(file: DriveFileMetadata) {
  const { name, mimeType, sizeBytes, checksum } = file
  return { name, mimeType, sizeBytes, checksum }
}

async function importFile(owner: SyncOwner, remote: LocatedFile) {
  await prisma.$transaction(async tx => {
    const file = await tx.file.create({
      data: {
        userId: owner.userId, connectedAccountId: owner.accountId, provider: 'google_drive',
        providerFileId: remote.id, ...fileProperties(remote), status: 'active', folderId: remote.folderId, verifyAfter: remote.checksum === null ? null : new Date(),
      },
    })
    await enqueueRecoveryInTransaction(tx, { file, enabled: recoveryEnabled(), priority: RECOVERY_BACKFILL_PRIORITY })
    await enqueueInTransaction(tx, { file, priority: syncMediaPriority })
  })
}

function mediaChanged(existing: File, remote: LocatedFile) {
  // WHY: A first checksum is not evidence of a content replacement. Preserve capture dates.
  return existing.mimeType !== remote.mimeType || existing.sizeBytes !== remote.sizeBytes ||
    (existing.checksum !== null && remote.checksum !== null && existing.checksum !== remote.checksum)
}

function metadataChanged(existing: File, remote: LocatedFile) {
  return existing.name !== remote.name || existing.checksum !== remote.checksum
}

function planUpdate(existing: File, remote: LocatedFile) {
  // WHY: Local trash requires an explicit restore, even if Drive still lists the file.
  const rediscovered = existing.status === 'deleted' && existing.providerMissing
  if (existing.status !== 'active' && !rediscovered) return null
  const replaced = mediaChanged(existing, remote)
  const moved = !existing.localPlacement && existing.folderId !== remote.folderId
  if (!rediscovered && !moved && !replaced && !metadataChanged(existing, remote)) return null
  return buildUpdate(existing, { remote, moved, replaced, rediscovered })
}

type FileChange = { remote: LocatedFile; moved: boolean; replaced: boolean; rediscovered: boolean }

function buildUpdate(existing: File, { remote, moved, replaced, rediscovered }: FileChange) {
  return {
    rediscovered,
    where: {
      id: existing.id, providerFileId: existing.providerFileId, userId: existing.userId,
      status: existing.status, providerMissing: existing.providerMissing, updatedAt: existing.updatedAt,
      ...(moved ? { localPlacement: false } : {}),
    },
    data: {
      ...fileProperties(remote),
      ...(rediscovered ? { status: 'active', deletedAt: null, providerMissing: false } : {}),
      ...(moved ? { folderId: remote.folderId } : {}),
      ...(replaced ? {
        originalSha256: null, originalSizeBytes: null, contentSha256: null, pendingSha256: null,
        compressedVersion: null, verifyAfter: remote.checksum === null ? null : new Date(),
        mediaIndexedAt: null, animationDelaysMs: Prisma.DbNull, capturedAt: null, galleryAt: existing.createdAt,
        mediaWidth: null, mediaHeight: null } : {}),
    },
  }
}

async function updateFile(existing: File, remote: LocatedFile) {
  const plan = planUpdate(existing, remote)
  if (!plan) return null
  return await prisma.$transaction(async tx => {
    const file = await tx.file.update({ where: plan.where, data: plan.data }).catch(error => {
      // WHY: An intervening trash, move, restore or replacement wins this scan.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') return null
      throw error
    })
    if (!file) return null
    const version = sourceVersion(file)
    const sourceChanged = sourceVersion(existing) !== version
    if (sourceChanged) {
      // WHY: Retire stale jobs under the file lock before a publisher can commit old bytes.
      await tx.mediaJob.deleteMany({ where: { fileId: file.id, userId: existing.userId, sourceVersion: { not: version } } })
      await tx.aiCanonicalPreview.deleteMany({ where: { fileId: file.id, userId: existing.userId } })
    }
    if (sourceChanged || plan.rediscovered) await enqueueRecoveryInTransaction(tx, { file, enabled: recoveryEnabled(), priority: RECOVERY_BACKFILL_PRIORITY })
    if (sourceChanged || plan.rediscovered) await enqueueInTransaction(tx, { file, priority: syncMediaPriority })
    return { sourceChanged }
  })
}

type Scan = {
  existing: File[]
  files: LocatedFile[]
  protectedIds: Set<string>
}

async function markMissing(userId: string, scan: Scan) {
  const present = new Set(scan.files.map(file => file.id))
  const missing = scan.existing.filter(file => file.status === 'active' &&
    !scan.protectedIds.has(file.providerFileId) && !present.has(file.providerFileId))
    .map(({ id, providerFileId, updatedAt }) => ({ id, providerFileId, updatedAt }))
  if (missing.length === 0) return 0
  const result = await prisma.$transaction(async tx => {
    const updated = await tx.file.updateMany({
      where: { OR: missing, userId, status: 'active' },
      data: { status: 'deleted', deletedAt: new Date(), providerMissing: true },
    })
    await tx.aiCanonicalPreview.deleteMany({ where: { userId, file: { status: 'deleted', providerMissing: true }, fileId: { in: missing.map(file => file.id) } } })
    return updated
  })
  return result.count
}

async function scanDrive(owner: SyncOwner): Promise<Scan> {
  const { userId, accountId } = owner
  const account = await prisma.connectedAccount.findFirstOrThrow({
    where: { id: accountId, userId, provider: 'google_drive', status: 'connected' },
  })
  const auth = await getAuthedGoogleClient(account)
  const drive = google.drive({ version: 'v3', auth })
  const appFolderId = await ensureGoogleAppFolder(account)
  const folders = await prisma.folder.findMany({
    where: { userId, connectedAccountId: accountId, deletedAt: null },
    select: { id: true, providerFolderId: true },
  })
  const placement = new Map(folders.map(folder => [folder.providerFolderId, folder.id]))
  const parentIds = [appFolderId, ...folders.map(folder => folder.providerFolderId).filter(hasText)]
  // WHY: Snapshot identities before listing. A concurrent replacement must not delete the new pointer.
  const protectedKeys = () => prisma.compressionObject.findMany({ where: owner, select: { objectId: true } })
  const protectedBefore = await protectedKeys()
  const existing = await prisma.file.findMany({ where: { userId, connectedAccountId: accountId, provider: 'google_drive' } })
  const listed = await listDriveFiles(drive, { appFolderId, parentIds })
  const protectedIds = new Set([...protectedBefore, ...await protectedKeys()].map(entry => entry.objectId))
  const files = listed.map(file => ({ ...file, folderId: file.parentId === appFolderId ? null : placement.get(file.parentId) ?? null }))
  return { existing, files, protectedIds }
}

export async function syncGoogleAppFolderFiles(accountId: string, userId: string): Promise<GoogleAppFolderSyncResult> {
  const owner = { accountId, userId }
  const scan = await scanDrive(owner)
  const byProviderId = new Map(scan.existing.map(file => [file.providerFileId, file]))
  let created = 0
  let updated = 0
  let contentChanged = false
  for (const remote of scan.files) {
    if (scan.protectedIds.has(remote.id)) continue
    const existing = byProviderId.get(remote.id)
    if (!existing) {
      await importFile(owner, remote)
      created += 1
      continue
    }
    const change = await updateFile(existing, remote)
    if (change) {
      updated += 1
      contentChanged ||= change.sourceChanged
    }
  }
  const deleted = await markMissing(userId, scan)
  await syncGoogleQuota(accountId).catch(() => undefined)
  return { accountId, created, updated, deleted, contentChanged }
}
