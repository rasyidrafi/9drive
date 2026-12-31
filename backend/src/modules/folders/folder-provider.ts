import type { ConnectedAccount, Folder } from '@prisma/client'
import { google } from '../google/google-sdk.js'
import { prisma } from '../../config/prisma.js'
import { ensureGoogleAppFolder, getAuthedGoogleClient } from '../google/google.service.js'

type ProviderFolder = Pick<Folder, 'id' | 'name' | 'parentId' | 'providerFolderId'>
const MAX_CONCURRENT_REPAIRS = 16
const pendingRepairs = new Map<string, Promise<string | null>>()

function hasProviderFolderId(id: string | null | undefined): id is string {
  return typeof id === 'string' && id !== ''
}

export function findFolderAccount(userId: string) {
  return prisma.connectedAccount.findFirst({
    where: { userId, provider: 'google_drive', status: 'connected' },
  })
}

async function folderDrive(account: ConnectedAccount) {
  const auth = await getAuthedGoogleClient(account)
  return google.drive({ version: 'v3', auth })
}

async function createDriveFolder(
  drive: Awaited<ReturnType<typeof folderDrive>>,
  target: { name: string; parentId: string },
) {
  const folder = await drive.files.create({
    requestBody: {
      name: target.name,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [target.parentId],
    },
    fields: 'id',
  })
  return hasProviderFolderId(folder.data.id) ? folder.data.id : null
}

export async function createProviderFolder(
  account: ConnectedAccount,
  folder: { name: string; parentProviderId?: string | null },
) {
  try {
    const drive = await folderDrive(account)
    const parentId = hasProviderFolderId(folder.parentProviderId)
      ? folder.parentProviderId
      : await ensureGoogleAppFolder(account)
    return await createDriveFolder(drive, { name: folder.name, parentId })
  } catch {
    console.error('Failed to create folder on Google Drive.')
    return null
  }
}

async function findParentProviderId({ parentId, userId, accountId }: { parentId: string | null; userId: string; accountId: string }) {
  if (parentId === null || parentId === '') return null
  const parent = await prisma.folder.findFirst({
    where: { id: parentId, userId, deletedAt: null, connectedAccountId: accountId },
    select: { providerFolderId: true },
  })
  return hasProviderFolderId(parent?.providerFolderId) ? parent.providerFolderId : null
}

async function healProviderFolder(folder: ProviderFolder, userId: string) {
  const account = await findFolderAccount(userId)
  if (account === null) return null
  const parentProviderId = await findParentProviderId({ parentId: folder.parentId, userId, accountId: account.id })
  const providerFolderId = await createProviderFolder(account, { name: folder.name, parentProviderId })
  if (providerFolderId === null) return null
  const updated = await prisma.folder.updateMany({
    where: {
      id: folder.id, userId, deletedAt: null, name: folder.name, parentId: folder.parentId,
      providerFolderId: folder.providerFolderId,
    },
    data: { providerFolderId, connectedAccountId: account.id },
  })
  return updated.count === 0 ? null : providerFolderId
}

export async function repairProviderFolder(folder: ProviderFolder, userId: string) {
  if (hasProviderFolderId(folder.providerFolderId)) return folder.providerFolderId
  const key = `${userId}:${folder.id}`
  const pending = pendingRepairs.get(key)
  if (pending !== undefined) return await pending
  if (pendingRepairs.size >= MAX_CONCURRENT_REPAIRS) return null
  const repair = healProviderFolder(folder, userId)
  pendingRepairs.set(key, repair)
  try {
    return await repair
  } finally {
    pendingRepairs.delete(key)
  }
}

type LinkedFolder = { providerFolderId: string; connectedAccount: ConnectedAccount; userId: string }

async function renameProviderFolder(folder: LinkedFolder, name: string) {
  try {
    const drive = await folderDrive(folder.connectedAccount)
    await drive.files.update({ fileId: folder.providerFolderId, requestBody: { name } })
  } catch {
    console.error('Failed to rename folder on Google Drive.')
  }
}

async function moveProviderFolder(folder: LinkedFolder, parentId: string | null) {
  try {
    const drive = await folderDrive(folder.connectedAccount)
    const appFolderId = await ensureGoogleAppFolder(folder.connectedAccount)
    const addParents = (await findParentProviderId({ parentId, userId: folder.userId, accountId: folder.connectedAccount.id })) ?? appFolderId
    const fileInfo = await drive.files.get({ fileId: folder.providerFolderId, fields: 'parents' })
    await drive.files.update({
      fileId: folder.providerFolderId,
      addParents,
      removeParents: fileInfo.data.parents?.join(','),
      fields: 'id, parents',
    })
  } catch {
    console.error('Failed to move folder on Google Drive.')
  }
}

export async function updateProviderFolder(
  folder: Pick<Folder, 'providerFolderId' | 'userId'> & {
    connectedAccount: ConnectedAccount | null
  },
  changes: { name?: string; parentId?: string | null },
) {
  if (!hasProviderFolderId(folder.providerFolderId) || folder.connectedAccount === null) return
  const linked = {
    providerFolderId: folder.providerFolderId,
    connectedAccount: folder.connectedAccount,
    userId: folder.userId,
  }
  // DESIGN: Provider updates are best-effort; local folder placement does not depend on them.
  if (changes.name !== undefined) await renameProviderFolder(linked, changes.name)
  if (changes.parentId !== undefined) await moveProviderFolder(linked, changes.parentId)
}
