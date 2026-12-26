import { useState, type FormEvent } from 'react'
import { apiFetch } from '@/lib/api'
import { discardThumbnails } from '@/lib/thumbnail-session'
import {
  defaultFolderColor,
  defaultFolderIconUrl,
  normalizeFolderColor,
} from '@/components/drive/folder-options'
import type { FolderItem } from '@/data/drive-data'
import { mapFolder, type BackendFolder } from './mapping'
import type { useDialogAction } from './dialog-action'

type DialogAction = ReturnType<typeof useDialogAction>['runDialogAction']

type FolderContext = {
  activeFolderId: string | null
  loadFiles: () => Promise<void>
  loadFolders: () => Promise<void>
  setMessage: (message: string) => void
}

type FolderRenameOptions = {
  activeFolder: FolderItem | null
  loadFiles: () => Promise<void>
  loadFolders: () => Promise<void>
  runDialogAction: DialogAction
}

type FolderDeleteOptions = {
  activeFolder: FolderItem | null
  bumpGridRevision: () => void
  loadFiles: () => Promise<void>
  loadFolders: () => Promise<void>
  runDialogAction: DialogAction
}

export function useFolderCreation({
  activeFolderId,
  loadFolders,
  setMessage,
}: Pick<FolderContext, 'activeFolderId' | 'loadFolders' | 'setMessage'>) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [color, setColor] = useState(defaultFolderColor)
  const [iconUrl, setIconUrl] = useState(defaultFolderIconUrl)

  async function createFolder(event: FormEvent) {
    event.preventDefault()
    try {
      await apiFetch('/folders', {
        method: 'POST',
        body: JSON.stringify({ name, color, iconUrl, parentId: activeFolderId ?? null }),
      })
      setName('')
      setColor(defaultFolderColor)
      setIconUrl(defaultFolderIconUrl)
      setOpen(false)
      await loadFolders()
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Failed to create folder')
    }
  }

  async function createDestination(name: string, parentId: string | null) {
    const { folder } = await apiFetch<{ folder: BackendFolder }>('/folders', {
      method: 'POST',
      body: JSON.stringify({ name, parentId }),
    })
    void loadFolders()
    return mapFolder(folder)
  }

  return {
    open,
    setOpen,
    name,
    setName,
    color,
    setColor,
    iconUrl,
    setIconUrl,
    createFolder,
    createDestination,
  }
}

export function useFolderRename({
  activeFolder,
  loadFiles,
  loadFolders,
  runDialogAction,
}: FolderRenameOptions) {
  const [open, setOpen] = useState(false)
  const [value, setValue] = useState('')
  const [color, setColor] = useState(defaultFolderColor)
  const [iconUrl, setIconUrl] = useState(defaultFolderIconUrl)

  function openRename() {
    setValue(activeFolder?.name ?? '')
    setColor(normalizeFolderColor(activeFolder?.color))
    setIconUrl(activeFolder?.iconUrl ?? defaultFolderIconUrl)
    setOpen(true)
  }

  function renameFolder(event: FormEvent) {
    event.preventDefault()
    const folderId = activeFolder?.id
    if (folderId === undefined || folderId === '') return
    void runDialogAction(async () => {
      await apiFetch(`/folders/${folderId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: value, color, iconUrl }),
      })
      setOpen(false)
      await Promise.all([loadFolders(), loadFiles()])
    }, 'Failed to rename folder')
  }

  return {
    open,
    setOpen,
    value,
    setValue,
    color,
    setColor,
    iconUrl,
    setIconUrl,
    openRename,
    renameFolder,
  }
}

export function useFolderDelete({
  activeFolder,
  bumpGridRevision,
  loadFiles,
  loadFolders,
  runDialogAction,
}: FolderDeleteOptions) {
  const [open, setOpen] = useState(false)

  function deleteFolder() {
    const folderId = activeFolder?.id
    if (folderId === undefined || folderId === '') return
    void runDialogAction(async () => {
      await apiFetch(`/folders/${folderId}`, { method: 'DELETE' })
      discardThumbnails()
      setOpen(false)
      await Promise.all([loadFolders(), loadFiles()])
      bumpGridRevision()
      window.dispatchEvent(new Event('9drive:storage-changed'))
    }, 'Failed to delete folder')
  }

  return { open, setOpen, deleteFolder }
}
