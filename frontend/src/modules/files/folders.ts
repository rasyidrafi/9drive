import type { FileItem, FolderItem } from '@/data/drive-data'

export const emptyFiles: FileItem[] = []
export const emptyFolders: FolderItem[] = []

type VisibleFoldersOptions = {
  allFolders: FolderItem[]
  activeFolderId: string | null
  folderOrder: string
  browsing: boolean
}

export function visibleFolders({
  allFolders,
  activeFolderId,
  folderOrder,
  browsing,
}: VisibleFoldersOptions) {
  if (!browsing) return emptyFolders
  const visible = allFolders.filter((folder) => (folder.parentId ?? null) === activeFolderId)
  if (folderOrder !== 'Name') return visible
  return [...visible].sort((first, second) => first.name.localeCompare(second.name))
}

export function folderBreadcrumbsFor({
  activeFolderId,
  foldersById,
}: {
  activeFolderId: string | null
  foldersById: Map<string, FolderItem>
}) {
  if (activeFolderId === null) return []
  const path: FolderItem[] = []
  const visited = new Set<string>()
  let current = foldersById.get(activeFolderId)
  while (current?.id !== undefined && current.id !== '' && !visited.has(current.id)) {
    path.unshift(current)
    visited.add(current.id)
    current =
      current.parentId === undefined || current.parentId === null || current.parentId === ''
        ? undefined
        : foldersById.get(current.parentId)
  }
  return path
}

export function folderDestination({ breadcrumbs }: { breadcrumbs: FolderItem[] }) {
  return ['My drive', ...breadcrumbs.map((folder) => folder.name)].join(' / ')
}
