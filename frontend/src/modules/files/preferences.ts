import { useCallback, useState } from 'react'
import type { FolderSizeScale } from '@/components/drive/FolderGrid'

export type FileViewMode = 'list' | 'grid'

const fileViewStorageKey = '9drive:all-files-view-mode'
const folderSizeStorageKey = '9drive:folder-size'
const folderSizeScales: FolderSizeScale[] = ['xs', 'sm', 'md', 'lg']

export function getStoredFileViewMode(): FileViewMode {
  try {
    return localStorage.getItem(fileViewStorageKey) === 'list' ? 'list' : 'grid'
  } catch {
    return 'grid'
  }
}

export function getStoredFolderSizeScale(): FolderSizeScale {
  try {
    const stored =
      typeof window === 'undefined' ? null : window.localStorage.getItem(folderSizeStorageKey)
    if (stored === null) return 'xs'
    return folderSizeScales.includes(stored as FolderSizeScale) ? (stored as FolderSizeScale) : 'xs'
  } catch {
    return 'xs'
  }
}

export function useFileBrowserPreferences() {
  const [fileViewMode, setFileViewMode] = useState<FileViewMode>(getStoredFileViewMode)
  const [folderSizeScale, setFolderSizeScale] = useState<FolderSizeScale>(getStoredFolderSizeScale)

  const changeFileViewMode = useCallback((mode: FileViewMode) => {
    setFileViewMode(mode)
    try {
      localStorage.setItem(fileViewStorageKey, mode)
    } catch {
      return
    }
  }, [])

  const changeFolderSize = useCallback((scale: FolderSizeScale) => {
    setFolderSizeScale(scale)
    try {
      localStorage.setItem(folderSizeStorageKey, scale)
    } catch {
      return
    }
  }, [])

  return { fileViewMode, folderSizeScale, changeFileViewMode, changeFolderSize }
}
