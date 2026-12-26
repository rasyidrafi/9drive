import { useMemo, type ReactNode } from 'react'
import { MoveDialog } from '@/components/drive/MoveDialog'
import { FileDetailsDrawer } from '@/components/drive/FileDetailsDrawer'
import type { useFileActions } from './actions'
import { moveSourceFolder, type useBrowserFiles, type useBrowserFolders, type useBrowserLocation } from './browser-listing'
import type { useBrowserOperations } from './browser-operations'
import { ConfirmActionDialog } from './confirm-dialog'
import type { useFileContextMenus } from './context-menus'
import { CreateFolderDialog } from './create-folder-dialog'
import { DialogAlert } from './dialog-alert'
import { InviteMemberDialog } from './invite-dialog'
import { providerLabel } from './mapping'
import { RenameFileDialog } from './rename-file-dialog'
import { RenameFolderDialog } from './rename-folder-dialog'
import { ShareLinkDialog } from './share-link-dialog'
import { UploadFilesDialog } from './upload-files-dialog'

type DialogProps = {
  location: ReturnType<typeof useBrowserLocation>
  listing: ReturnType<typeof useBrowserFiles>
  folders: ReturnType<typeof useBrowserFolders>
  menus: ReturnType<typeof useFileContextMenus>
  operations: ReturnType<typeof useBrowserOperations>
  actions: ReturnType<typeof useFileActions>
}

function BrowserCreationDialogs({ location, folders, operations, loading }: Pick<DialogProps, 'location' | 'folders' | 'operations'> & { loading: boolean }) {
  const { upload, folderCreation, connectedAccounts } = operations
  return (
    <>
      <UploadFilesDialog
        open={upload.open}
        loading={loading}
        selectedFiles={upload.selectedFiles}
        isUploadDragging={upload.isUploadDragging}
        accounts={connectedAccounts}
        targetAccountId={upload.targetAccountId}
        onTargetAccountChange={upload.setTargetAccountId}
        activeFolderId={location.activeFolderId}
        activeFolderName={folders.activeFolder?.name}
        uploadFolderId={upload.uploadFolderId}
        onUploadFolderChange={upload.setUploadFolderId}
        allFolders={folders.allFolders}
        onClose={() => upload.setOpen(false)}
        onSubmit={(event) => { void upload.upload(event) }}
        onDrag={upload.handleUploadDrag}
        onSelectFiles={upload.selectUploadFiles}
        onRemoveFile={upload.removeUploadFile}
      />
      <CreateFolderDialog
        open={folderCreation.open}
        pending={false}
        name={folderCreation.name}
        color={folderCreation.color}
        iconUrl={folderCreation.iconUrl}
        onNameChange={folderCreation.setName}
        onColorChange={folderCreation.setColor}
        onIconChange={folderCreation.setIconUrl}
        onClose={() => folderCreation.setOpen(false)}
        onSubmit={(event) => { void folderCreation.createFolder(event) }}
        submitLabel="Create folder"
      />
    </>
  )
}

function BrowserMoveDialog({ listing, folders, actions, operations }: Pick<DialogProps, 'listing' | 'folders' | 'actions' | 'operations'>) {
  const { files } = listing
  const { moveTarget, moveFile, closeMove } = actions
  const sourceId = useMemo(() => moveTarget === null ? undefined : moveSourceFolder({ files, moveTarget }), [files, moveTarget])
  if (moveTarget === null) return null
  return (
    <MoveDialog
      description={moveTarget.name ?? `${moveTarget.ids.length} selected files`}
      sourceId={sourceId}
      folders={folders.allFolders}
      loading={folders.foldersPending}
      error={folders.foldersError}
      retry={() => { void folders.loadFolders() }}
      onMove={moveFile}
      onCreate={operations.folderCreation.createDestination}
      onClose={closeMove}
    />
  )
}

function BrowserTrashDialog({ actions, operations, alert }: Pick<DialogProps, 'actions' | 'operations'> & { alert: ReactNode }) {
  const { deleteTarget, closeDelete } = actions
  const count = deleteTarget?.ids.length ?? 0
  const name = deleteTarget?.name ?? (count === 1 ? 'the selected file' : `${count} selected files`)
  return (
    <ConfirmActionDialog
      open={deleteTarget !== null}
      title={count === 1 ? 'Move file to Trash' : 'Move files to Trash'}
      description={`Move ${name} to Trash? You can restore them from Trash.`}
      pending={operations.dialog.dialogPending}
      confirmLabel="Move to Trash"
      confirmVariant="danger"
      onClose={closeDelete}
      onConfirm={operations.deleteFile.deleteFile}
      alert={alert}
    />
  )
}

function BrowserFolderDialogs({ menus, operations, alert }: Pick<DialogProps, 'menus' | 'operations'> & { alert: ReactNode }) {
  const { folderRename, folderDelete, dialog: { dialogPending } } = operations
  const name = menus.activeFolderForMenu?.name ?? ''
  return (
    <>
      <RenameFolderDialog
        open={folderRename.open}
        pending={dialogPending}
        folderName={name}
        value={folderRename.value}
        color={folderRename.color}
        iconUrl={folderRename.iconUrl}
        onChange={folderRename.setValue}
        onColorChange={folderRename.setColor}
        onIconChange={folderRename.setIconUrl}
        onClose={() => folderRename.setOpen(false)}
        onSubmit={folderRename.renameFolder}
        alert={alert}
      />
      <ConfirmActionDialog
        open={folderDelete.open}
        title="Delete Folder"
        description={`Delete folder ${name} and its subfolders? Files inside move to Trash, where you can restore them.`}
        pending={dialogPending}
        confirmLabel="Delete"
        confirmVariant="danger"
        onClose={() => folderDelete.setOpen(false)}
        onConfirm={folderDelete.deleteFolder}
        alert={alert}
      />
    </>
  )
}

function BrowserInviteDialog({ menus, operations: { invites } }: Pick<DialogProps, 'menus' | 'operations'>) {
  return (
    <InviteMemberDialog
      open={invites.open}
      targetLabel={invites.targetType === 'file' ? menus.activeFile?.name ?? 'file' : menus.activeFolderForMenu?.name ?? 'folder'}
      email={invites.email}
      role={invites.role}
      message={invites.message}
      inviting={invites.inviting}
      onEmailChange={(value) => invites.patch({ email: value })}
      onRoleChange={(value) => invites.patch({ role: value })}
      onClose={invites.closeInvite}
      onSubmit={(event) => { void invites.sendInvite(event) }}
    />
  )
}

export function BrowserDialogs({ location, listing, folders, menus, operations, actions }: DialogProps) {
  const { detailOpen, setDetailOpen, renameFile, share, dialog } = operations
  const { activeFile } = menus
  const alert = dialog.dialogError !== '' ? <DialogAlert message={dialog.dialogError} /> : null
  return (
    <>
      <FileDetailsDrawer open={detailOpen} file={activeFile} onClose={() => setDetailOpen(false)} />
      <BrowserCreationDialogs location={location} folders={folders} operations={operations} loading={actions.loading} />
      <RenameFileDialog
        open={renameFile.open}
        pending={dialog.dialogPending}
        fileName={activeFile?.name}
        value={renameFile.value}
        onChange={renameFile.setValue}
        onClose={() => renameFile.setOpen(false)}
        onSubmit={renameFile.renameFile}
        alert={alert}
      />
      <BrowserMoveDialog listing={listing} folders={folders} actions={actions} operations={operations} />
      <BrowserTrashDialog actions={actions} operations={operations} alert={alert} />
      <ShareLinkDialog
        sharing={share.sharing}
        onClose={share.closeShare}
        onCopy={share.copyShare}
        onMakePublic={share.makePublic}
        googleProvider={providerLabel('google_drive')}
      />
      <BrowserFolderDialogs menus={menus} operations={operations} alert={alert} />
      <BrowserInviteDialog menus={menus} operations={operations} />
    </>
  )
}
