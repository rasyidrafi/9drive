import { useState } from 'react'
import type { useToast } from '@/components/ui/toast'
import { apiFetch } from '@/lib/api'
import { useDriveLayoutActions } from '@/layouts/DriveLayout'
import type { useFileActions } from './actions'
import type { useBrowserFiles, useBrowserFolders, useBrowserLocation } from './browser-listing'
import type { useFileContextMenus } from './context-menus'
import { useDeleteFile } from './delete-actions'
import { useDialogAction } from './dialog-action'
import { useFolderCreation, useFolderDelete, useFolderRename } from './folder-actions'
import type { FileActionTarget } from './mapping'
import { useRenameFile } from './rename-actions'
import type { useFileSelection } from './selection'
import { useInvites, useShareDialog } from './share-actions'
import { useDriveSync } from './sync-actions'
import { useUploadDialog } from './upload-dialog'

type OperationsOptions = {
  notify: BrowserNotify
  location: ReturnType<typeof useBrowserLocation>
  listing: ReturnType<typeof useBrowserFiles>
  folders: ReturnType<typeof useBrowserFolders>
  menus: ReturnType<typeof useFileContextMenus>
  actions: ReturnType<typeof useFileActions>
  forgetSelection: ReturnType<typeof useFileSelection>['forgetSelection']
  setMessage: (message: string) => void
}

export type BrowserNotify = ReturnType<typeof useToast>['notify']

async function linkFolderToGoogle(folderId: string, { reloadFolders, notify }: {
  reloadFolders: () => Promise<void>; notify: BrowserNotify
}) {
  try {
    await apiFetch(`/folders/${encodeURIComponent(folderId)}/provider-link`, { method: 'POST' })
    await reloadFolders()
    notify('Folder linked to Google Drive')
  } catch {
    notify('Could not link this folder. Check your Google Drive connection, then try again.', true)
  }
}

export function useBrowserOperations({ location, listing, folders, menus, actions, forgetSelection, setMessage, notify }: OperationsOptions) {
  const { activeFolderId, filesPath, browsing } = location
  const { activeFile, activeFolderForMenu } = menus
  const { loading, deleteTarget, closeDelete, openDelete } = actions
  const [gridRevision, setGridRevision] = useState(0)
  const bumpGridRevision = () => setGridRevision((value) => value + 1)
  const [detailOpen, setDetailOpen] = useState(false)
  const dialog = useDialogAction(notify)
  const { setDialogError, runDialogAction } = dialog
  const upload = useUploadDialog({ activeFolderId, loading, setMessage })
  const folderCreation = useFolderCreation({ activeFolderId, loadFolders: folders.reloadFolders, dialog })
  const folderRename = useFolderRename({ activeFolder: activeFolderForMenu, loadFiles: listing.reloadFiles, loadFolders: folders.reloadFolders, runDialogAction })
  const folderDelete = useFolderDelete({
    activeFolder: activeFolderForMenu, bumpGridRevision,
    loadFiles: listing.reloadFiles, loadFolders: folders.reloadFolders, runDialogAction,
  })
  const renameFile = useRenameFile({ activeFile, loadFiles: listing.reloadFiles, runDialogAction })
  const deleteFile = useDeleteFile({ deleteTarget, loadFiles: listing.reloadFiles, forgetSelection, closeDelete, runDialogAction })
  const share = useShareDialog({ setMessage, filesPath })
  const invites = useInvites({ activeFile, activeFolder: activeFolderForMenu }, notify)
  const sync = useDriveSync({ loadFiles: listing.reloadFiles, bumpGridRevision, setMessage, notify })
  const { accounts: connectedAccounts } = useDriveLayoutActions()

  function openDeletePrompt(target: FileActionTarget) {
    setDialogError('')
    openDelete(target)
  }

  return {
    gridRevision, detailOpen, setDetailOpen, dialog, upload, folderCreation, folderRename, folderDelete,
    renameFile, deleteFile, share, invites, sync, connectedAccounts, openDeletePrompt,
    linkFolderToGoogle: (folderId: string) => linkFolderToGoogle(folderId, { reloadFolders: folders.reloadFolders, notify }),
    canSync: browsing && connectedAccounts.some((account) => account.provider === 'google_drive'),
  }
}
