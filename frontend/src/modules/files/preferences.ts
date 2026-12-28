import { useCallback, useState } from 'react'

export type FileViewMode = 'list' | 'grid'

const fileViewStorageKey = '9drive:all-files-view-mode'

export function getStoredFileViewMode(): FileViewMode {
  try {
    return localStorage.getItem(fileViewStorageKey) === 'list' ? 'list' : 'grid'
  } catch {
    return 'grid'
  }
}

export function useFileBrowserPreferences() {
  const [fileViewMode, setFileViewMode] = useState<FileViewMode>(getStoredFileViewMode)

  const changeFileViewMode = useCallback((mode: FileViewMode) => {
    setFileViewMode(mode)
    try {
      localStorage.setItem(fileViewStorageKey, mode)
    } catch {
      return
    }
  }, [])

  return { fileViewMode, changeFileViewMode }
}
