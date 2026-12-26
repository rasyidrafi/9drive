import type { ConnectedAccount, Folder } from '@prisma/client'
import { google } from '../google/google-sdk.js'
import { prisma } from '../../config/prisma.js'
import { ensureGoogleAppFolder, getAuthedGoogleClient } from '../google/google.service.js'

type ProviderFolder = Pick<Folder, 'id' | 'name' | 'parentId' | 'providerFolderId'>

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
  return folder.data.id ?? null
}

export async function createProviderFolder(
  account: ConnectedAccount,
  folder: { name: string; parentProviderId?: string | null },
) {
  try {
    const drive = await folderDrive(account)
    const appFolderId = await ensureGoogleAppFolder(account)
    const parentId = hasProviderFolderId(folder.parentProviderId)
      ? folder.parentProviderId
      : appFolderId
    return await createDriveFolder(drive, { name: folder.name, parentId })
  } catch {
    console.error('Failed to create folder on Google Drive.')
    return null
  }
}

async function findParentProviderId(parentId: string | null, userId: string) {
  if (parentId === null || parentId === '') return null
  const parent = await prisma.folder.findFirst({ where: { id: parentId, userId } })
  return hasProviderFolderId(parent?.providerFolderId) ? parent.providerFolderId : null
}

async function healProviderFolder(
  folder: ProviderFolder,
  context: {
    drive: Awaited<ReturnType<typeof folderDrive>>
    appFolderId: string
    accountId: string
    userId: string
  },
) {
  try {
    const parentId =
      (await findParentProviderId(folder.parentId, context.userId)) ?? context.appFolderId
    const providerFolderId = await createDriveFolder(context.drive, { name: folder.name, parentId })
    if (!hasProviderFolderId(providerFolderId)) return
    await prisma.folder.update({
      where: { id: folder.id, userId: context.userId },
      data: { providerFolderId, connectedAccountId: context.accountId },
    })
    folder.providerFolderId = providerFolderId
  } catch {
    console.error('Failed to repair a Google Drive folder link.')
  }
}

export async function ensureProviderFolderIds(folders: ProviderFolder[], userId: string) {
  const missing = folders.filter((folder) => !hasProviderFolderId(folder.providerFolderId))
  if (missing.length === 0) return
  const account = await findFolderAccount(userId)
  if (account === null) return
  try {
    const drive = await folderDrive(account)
    const appFolderId = await ensureGoogleAppFolder(account)
    for (const folder of missing) {
      await healProviderFolder(folder, { drive, appFolderId, accountId: account.id, userId })
    }
  } catch {
    console.error('Failed to prepare Google Drive folder repair.')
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
    const addParents = (await findParentProviderId(parentId, folder.userId)) ?? appFolderId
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
