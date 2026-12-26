import { useCallback, useState, type MouseEvent } from 'react'
import type { FileItem, FolderItem } from '@/data/drive-data'

type MenuPosition = { left: number; top: number }
type FileMenuState = MenuPosition & { file: FileItem | null }
type FolderMenuState = MenuPosition & { folder: FolderItem | null }
type EmptyMenuState = MenuPosition & { open: boolean }

const closedFileMenu: FileMenuState = { left: 0, top: 0, file: null }
const closedFolderMenu: FolderMenuState = { left: 0, top: 0, folder: null }
const closedEmptyMenu: EmptyMenuState = { left: 0, top: 0, open: false }

function menuPosition(event: MouseEvent<HTMLElement>): MenuPosition {
  if (event.clientX !== 0 || event.clientY !== 0) return { left: event.clientX, top: event.clientY }
  const rect = event.currentTarget.getBoundingClientRect()
  return { left: rect.left, top: rect.bottom }
}

export function useFileContextMenus() {
  const [contextMenu, setContextMenu] = useState<FileMenuState>(closedFileMenu)
  const [folderContextMenu, setFolderContextMenu] = useState<FolderMenuState>(closedFolderMenu)
  const [emptyContextMenu, setEmptyContextMenu] = useState<EmptyMenuState>(closedEmptyMenu)
  const [activeFile, setActiveFile] = useState<FileItem | null>(null)
  const [activeFolderForMenu, setActiveFolderForMenu] = useState<FolderItem | null>(null)

  const openContext = useCallback((event: MouseEvent<HTMLElement>, file: FileItem) => {
    event.preventDefault()
    event.stopPropagation()
    setActiveFile(file)
    setContextMenu({ ...menuPosition(event), file })
  }, [])

  const openFolderMenu = useCallback((event: MouseEvent<HTMLElement>, folder: FolderItem) => {
    event.preventDefault()
    event.stopPropagation()
    setActiveFolderForMenu(folder)
    setFolderContextMenu({ ...menuPosition(event), folder })
  }, [])

  const openEmptyContextMenu = useCallback((event: MouseEvent<HTMLElement>) => {
    event.preventDefault()
    setEmptyContextMenu({ left: event.clientX, top: event.clientY, open: true })
  }, [])

  const closeFileMenu = useCallback(() => setContextMenu(closedFileMenu), [])
  const closeFolderMenu = useCallback(() => setFolderContextMenu(closedFolderMenu), [])
  const closeEmptyMenu = useCallback(() => setEmptyContextMenu(closedEmptyMenu), [])

  return {
    contextMenu,
    folderContextMenu,
    emptyContextMenu,
    activeFile,
    activeFolderForMenu,
    openContext,
    openFolderMenu,
    openEmptyContextMenu,
    closeFileMenu,
    closeFolderMenu,
    closeEmptyMenu,
  }
}
