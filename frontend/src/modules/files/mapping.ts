import type { FileItem, FolderItem } from '@/data/drive-data'
import { apiFetch, formatBytes, formatDate } from '@/lib/api'
import type { FilePage } from '@/lib/file-pages'

export type BackendFile = {
  integrityError?: FileItem['integrityError']
  verificationPending?: boolean
  thumbnailVersion: string
  thumbnailPositionX?: number | null
  thumbnailPositionY?: number | null
  id: string
  name: string
  mimeType: string
  presentation?: FileItem['presentation']
  compressed?: boolean
  sizeBytes: string
  mediaWidth?: number | null
  mediaHeight?: number | null
  createdAt: string
  folderId?: string | null
  connectedAccount?: { email: string; provider: string }
  folder?: { id: string; name: string } | null
}

export type BackendFolder = {
  id: string
  name: string
  color: string
  iconUrl?: string | null
  parentId?: string | null
  providerFolderId?: string | null
  updatedAt: string
}

export type FileActionTarget = { ids: string[]; name?: string }

export const maxFileBatch = 100

export function mimeToKind(mimeType: string): FileItem['kind'] {
  if (mimeType.startsWith('image/')) return 'image'
  if (mimeType.startsWith('video/')) return 'video'
  if (mimeType.includes('pdf')) return 'pdf'
  return 'doc'
}

export function providerLabel(provider: string | undefined) {
  if (provider === 's3') return 'S3 Storage'
  return 'Google Drive'
}

export function mapFile(file: BackendFile): FileItem {
  return {
    id: file.id,
    thumbnailVersion: file.thumbnailVersion,
    thumbnailPositionX: file.thumbnailPositionX,
    thumbnailPositionY: file.thumbnailPositionY,
    name: file.name,
    mimeType: file.mimeType,
    presentation: file.presentation,
    compressed: file.compressed,
    integrityError: file.integrityError,
    verificationPending: file.verificationPending,
    sizeBytes: file.sizeBytes,
    mediaWidth: file.mediaWidth,
    mediaHeight: file.mediaHeight,
    createdAt: file.createdAt,
    accountEmail: file.connectedAccount?.email,
    accountProvider: providerLabel(file.connectedAccount?.provider),
    date: formatDate(file.createdAt),
    size: formatBytes(file.sizeBytes),
    access: file.connectedAccount?.email ?? providerLabel(file.connectedAccount?.provider),
    kind: mimeToKind(file.mimeType),
    shared: 1,
    folderId: file.folderId,
    folderName: file.folder?.name,
  }
}

export function mapFolder(folder: BackendFolder): FolderItem {
  return {
    id: folder.id,
    name: folder.name,
    color: folder.color,
    iconUrl: folder.iconUrl,
    parentId: folder.parentId,
    providerFolderId: folder.providerFolderId,
    updated: `Updated ${formatDate(folder.updatedAt)}`,
  }
}

export async function fetchFiles(path: string, signal: AbortSignal) {
  const data = await apiFetch<FilePage<BackendFile>>(path, { signal })
  return { ...data, files: data.files.map(mapFile) }
}

export async function fetchFolders(path: string, signal: AbortSignal) {
  const data = await apiFetch<{ folders: BackendFolder[] }>(path, { signal })
  return data.folders.map(mapFolder)
}

export function fileWithId(file: FileItem): string | undefined {
  return file.id === undefined || file.id === '' ? undefined : file.id
}

export function folderWithId(folder: FolderItem): string | undefined {
  return folder.id === undefined || folder.id === '' ? undefined : folder.id
}

export function hasFileId(file: FileItem | null): file is FileItem & { id: string } {
  return file !== null && (file.id ?? '') !== ''
}

export function hasFolderId(folder: FolderItem | null): folder is FolderItem & { id: string } {
  return folder !== null && (folder.id ?? '') !== ''
}
