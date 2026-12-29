export type FolderItem = {
  id?: string
  name: string
  updated: string
  color: string
  iconUrl?: string | null
  parentId?: string | null
  providerFolderId?: string | null
}

export type FilePresentation = {
  mimeType: string
  outcome: 'NORMAL' | 'REPAIRED' | 'PARTIAL'
  version: string
}

export type FileItem = {
  integrityError?: 'UPLOAD_DIGEST_MISMATCH'
  verificationPending?: boolean
  presentation?: FilePresentation
  thumbnailVersion?: string
  // DESIGN: Focal coordinates are normalized (0–1); missing coordinates default to center.
  thumbnailPositionX?: number | null
  thumbnailPositionY?: number | null
  id?: string
  name: string
  mimeType?: string
  compressed?: boolean
  date: string
  size: string
  sizeBytes?: string
  mediaWidth?: number | null
  mediaHeight?: number | null
  access: string
  accountEmail?: string
  accountProvider?: string
  createdAt?: string
  kind: 'doc' | 'image' | 'video' | 'pdf'
  shared: number
  owner?: string
  location?: string
  archivedDate?: string
  starredDate?: string
  openedDate?: string
  folderId?: string | null
  folderName?: string | null
}
