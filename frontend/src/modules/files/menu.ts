import type { MouseEvent } from 'react'
import type { FileItem, FolderItem } from '@/data/drive-data'

export type MenuPosition = { left: number; top: number }
export type FileMenuState = MenuPosition & { file: FileItem | null }
export type FolderMenuState = MenuPosition & { folder: FolderItem | null }
export type EmptyMenuState = MenuPosition & { open: boolean }

export const closedFileMenu: FileMenuState = { left: 0, top: 0, file: null }
export const closedFolderMenu: FolderMenuState = { left: 0, top: 0, folder: null }
export const closedEmptyMenu: EmptyMenuState = { left: 0, top: 0, open: false }

export function menuPosition(event: MouseEvent<HTMLElement>): MenuPosition {
  if (event.clientX !== 0 || event.clientY !== 0) return { left: event.clientX, top: event.clientY }
  const rect = event.currentTarget.getBoundingClientRect()
  return { left: rect.left, top: rect.bottom }
}
