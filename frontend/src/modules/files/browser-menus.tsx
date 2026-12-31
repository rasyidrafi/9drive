import { EmptyAreaContextMenu } from '@/components/drive/EmptyAreaContextMenu'
import { FileContextMenu } from '@/components/drive/FileContextMenu'
import { FolderContextMenu } from '@/components/drive/FolderContextMenu'
import { canCompressFile } from '@/components/drive/compression'
import { Skeleton } from '@/components/ui/skeleton'
import type { FileItem } from '@/data/drive-data'
import type { useFileActions } from './actions'
import type { useBrowserCompression } from './browser-compression'
import type { useBrowserFiles } from './browser-listing'
import type { BrowserNotify, useBrowserOperations } from './browser-operations'
import type { useFileContextMenus } from './context-menus'
import { hasFileId, hasFolderId } from './mapping'

type MenuProps = {
  menus: ReturnType<typeof useFileContextMenus>
  actions: ReturnType<typeof useFileActions>
  operations: ReturnType<typeof useBrowserOperations>
  compression: ReturnType<typeof useBrowserCompression>
}

type FileMenuProps = MenuProps & {
  starsState: ReturnType<typeof useBrowserFiles>['starsState']
  openPreview: (file: FileItem) => void
  notify: BrowserNotify
}

function toggleMenuStar({
  menus,
  starsState,
  notify,
}: Pick<FileMenuProps, 'menus' | 'starsState' | 'notify'>) {
  const {
    contextMenu: { file },
    closeFileMenu,
  } = menus
  if (!hasFileId(file)) return
  const id = file.id
  closeFileMenu()
  const removing = starsState.stars?.has(id) === true
  void starsState.toggleStar(id).then((saved) => {
    if (saved) notify(removing ? 'Removed from Starred' : 'Added to Starred')
    else
      notify(
        removing ? 'Could not remove star. Try again.' : 'Could not add star. Try again.',
        true,
      )
  })
}

function fileMenuCommands({ menus, actions, operations, openPreview }: FileMenuProps) {
  const {
    contextMenu: { file },
    activeFile,
    closeFileMenu,
  } = menus
  const { dialog, renameFile, share, invites, setDetailOpen, openDeletePrompt } = operations

  return {
    view: () => {
      if (activeFile !== null) openPreview(activeFile)
    },
    download: () => {
      if (!hasFileId(file)) return
      closeFileMenu()
      void actions.downloadFile(file)
    },
    share: () => {
      if (!hasFileId(file)) return
      closeFileMenu()
      share.openShare(file)
    },
    copyLink: () => {
      closeFileMenu()
      if (file !== null) void actions.copyFileLink(file)
    },
    invite: () => {
      if (!hasFileId(activeFile)) return
      invites.inviteToFile()
      closeFileMenu()
    },
    rename: () => {
      dialog.setDialogError('')
      renameFile.openRename()
      closeFileMenu()
    },
    move: () => {
      if (hasFileId(file)) actions.setMoveTarget({ ids: [file.id], name: file.name })
      closeFileMenu()
    },
    details: () => {
      setDetailOpen(true)
      closeFileMenu()
    },
    remove: () => {
      if (hasFileId(file)) openDeletePrompt({ ids: [file.id], name: file.name })
      closeFileMenu()
    },
  }
}

export function BrowserFileMenu(props: FileMenuProps) {
  const {
    menus: { contextMenu, closeFileMenu },
    starsState,
    compression,
  } = props
  const { file } = contextMenu
  const { stars, loading, saving } = starsState
  const commands = fileMenuCommands(props)
  const starStatus = loading ? (
    <Skeleton variant="inline" label="Loading stars…" />
  ) : stars === null ? (
    'Stars unavailable'
  ) : undefined
  return (
    <FileContextMenu
      x={contextMenu.left}
      y={contextMenu.top}
      file={file}
      starred={hasFileId(file) && stars?.has(file.id) === true}
      starStatus={starStatus}
      starSaving={saving}
      onClose={closeFileMenu}
      onToggleStar={() => toggleMenuStar(props)}
      onView={commands.view}
      onDownload={commands.download}
      onCompress={
        file && canCompressFile(file)
          ? () => compression.compressFile({ file, closeMenu: closeFileMenu })
          : undefined
      }
      onRename={commands.rename}
      onMove={commands.move}
      onDetails={commands.details}
      onShare={commands.share}
      onCopyLink={commands.copyLink}
      onInvite={commands.invite}
      onDelete={commands.remove}
    />
  )
}

export function BrowserFolderMenu({ menus, actions, operations }: Omit<MenuProps, 'compression'>) {
  const { folderContextMenu, activeFolderForMenu: folder, closeFolderMenu } = menus
  const { folderRename, folderDelete, dialog, invites } = operations
  const unlinkedFolderId = hasFolderId(folder) && (folder.providerFolderId ?? '') === '' ? folder.id : undefined
  return (
    <FolderContextMenu
      x={folderContextMenu.left}
      y={folderContextMenu.top}
      folder={folderContextMenu.folder}
      onClose={closeFolderMenu}
      onRename={() => {
        dialog.setDialogError('')
        folderRename.openRename()
        closeFolderMenu()
      }}
      onInvite={() => {
        if (!hasFolderId(folder)) return
        invites.inviteToFolder()
        closeFolderMenu()
      }}
      onCopyLink={() => {
        if (!hasFolderId(folder)) return
        closeFolderMenu()
        void actions.copyFolderLink(folder)
      }}
      onLinkProvider={unlinkedFolderId !== undefined && operations.canSync ? () => {
        closeFolderMenu()
        void operations.linkFolderToGoogle(unlinkedFolderId)
      } : undefined}
      onDelete={() => {
        dialog.setDialogError('')
        folderDelete.setOpen(true)
        closeFolderMenu()
      }}
    />
  )
}

export function BrowserEmptyMenu({
  menus,
  operations,
  loading,
}: Pick<MenuProps, 'menus' | 'operations'> & { loading: boolean }) {
  const { emptyContextMenu, closeEmptyMenu } = menus
  return (
    <EmptyAreaContextMenu
      x={emptyContextMenu.left}
      y={emptyContextMenu.top}
      open={emptyContextMenu.open}
      onClose={closeEmptyMenu}
      onUpload={() => {
        if (!loading) operations.upload.setOpen(true)
        closeEmptyMenu()
      }}
      onCreateFolder={() => {
        operations.folderCreation.setOpen(true)
        closeEmptyMenu()
      }}
    />
  )
}
