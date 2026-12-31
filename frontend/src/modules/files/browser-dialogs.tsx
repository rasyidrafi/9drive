import { Select } from '@/components/ui/select'
import { useMemo } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { FolderAppearanceFields } from './appearance-fields'
import { MoveDialog } from '@/components/drive/MoveDialog'
import { FileDetailsDrawer } from '@/components/drive/FileDetailsDrawer'
import type { useFileActions } from './actions'
import {
  moveSourceFolder,
  type useBrowserFiles,
  type useBrowserFolders,
  type useBrowserLocation,
} from './browser-listing'
import type { useBrowserOperations } from './browser-operations'
import type { useFileContextMenus } from './context-menus'
import { providerLabel } from './mapping'
import { ShareLinkDialog } from './share-link-dialog'
import { UploadFilesDialog } from './upload-files-dialog'

const MAX_FILE_NAME_LENGTH = 255

export function UnavailablePreviewDialog({ open, error, onClose, onRetry }: {
  open: boolean
  error: boolean
  onClose: () => void
  onRetry: () => void
}) {
  return (
    <Dialog open={open} title={error ? 'Unable to load file' : 'File unavailable'}
      description={error ? 'There was a problem loading this file. Please try again.' : 'This file is no longer available in this view. It may have been moved, removed, or you may no longer have access.'}
      onClose={onClose}>
      <div className="flex justify-end gap-3">
        <Button variant="outline" onClick={onClose}>Close</Button>
        <Button onClick={onRetry}>Retry</Button>
      </div>
    </Dialog>
  )
}

type Operations = ReturnType<typeof useBrowserOperations>

type DialogProps = {
  location: ReturnType<typeof useBrowserLocation>
  listing: ReturnType<typeof useBrowserFiles>
  folders: ReturnType<typeof useBrowserFolders>
  menus: ReturnType<typeof useFileContextMenus>
  operations: Operations
  actions: ReturnType<typeof useFileActions>
}

function DialogAlert({ message }: { message: string }) {
  if (message === '') return null
  return (
    <p role="alert" className="text-sm text-danger">
      {message}
    </p>
  )
}

function FolderFields({
  folder,
}: {
  folder: Operations['folderCreation'] | Operations['folderRename']
}) {
  return (
    <FolderAppearanceFields
      color={folder.color}
      iconUrl={folder.iconUrl}
      onColorChange={folder.setColor}
      onIconChange={folder.setIconUrl}
    />
  )
}

function CreateFolderDialog({ folder }: { folder: Operations['folderCreation'] }) {
  const close = () => folder.setOpen(false)
  const { dialogPending, dialogError } = folder.dialog
  return (
    <Dialog open={folder.open} busy={dialogPending} title="New folder" className="folio-compact-dialog" onClose={close}>
      <form
        onSubmit={(event) => {
          void folder.createFolder(event)
        }}
        className="grid min-w-0 grid-cols-1 gap-3"
      >
        <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-semibold">
          Folder name
          <Input
            value={folder.name}
            disabled={dialogPending}
            onChange={(event) => folder.setName(event.target.value)}
            placeholder="Project Assets"
            required
          />
        </label>
        <fieldset disabled={dialogPending} className="min-w-0">
          <FolderFields folder={folder} />
        </fieldset>
        <DialogAlert message={dialogError} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" disabled={dialogPending} onClick={close}>
            Cancel
          </Button>
          <Button type="submit" loading={dialogPending}>Create folder</Button>
        </div>
      </form>
    </Dialog>
  )
}

function RenameDialog({
  target,
  name,
  dialog,
}: {
  target: Operations['renameFile'] | Operations['folderRename']
  name: string | undefined
  dialog: Operations['dialog']
}) {
  const folder = 'renameFolder' in target
  const close = () => {
    if (!dialog.dialogPending) target.setOpen(false)
  }
  return (
    <Dialog
      open={target.open}
      busy={dialog.dialogPending}
      title={folder ? 'Rename folder' : 'Rename file'}
      description={name}
      className={folder ? 'folio-compact-dialog' : undefined}
      onClose={close}
    >
      <form onSubmit={folder ? target.renameFolder : target.renameFile} className="grid gap-4">
        <label className="grid gap-2 text-sm font-semibold">
          {folder ? 'Folder name' : 'File name'}
          <Input
            data-rename={folder ? 'name' : 'file'}
            value={target.value}
            disabled={dialog.dialogPending}
            required
            maxLength={folder ? undefined : MAX_FILE_NAME_LENGTH}
            onChange={(event) => target.setValue(event.target.value)}
          />
        </label>
        {folder && <fieldset disabled={dialog.dialogPending} className="min-w-0">
          <FolderFields folder={target} />
        </fieldset>}
        <DialogAlert message={dialog.dialogError} />
        <div className="flex justify-end gap-3">
          <Button type="button" variant="outline" disabled={dialog.dialogPending} onClick={close}>
            Cancel
          </Button>
          <Button type="submit" loading={dialog.dialogPending}>Rename</Button>
        </div>
      </form>
    </Dialog>
  )
}

function ConfirmActionDialog({
  open,
  title,
  description,
  dialog,
  confirmLabel,
  onClose,
  onConfirm,
}: {
  open: boolean
  title: string
  description: string
  dialog: Operations['dialog']
  confirmLabel: string
  onClose: () => void
  onConfirm: () => void
}) {
  return (
    <Dialog
      open={open}
      title={title}
      description={description}
      busy={dialog.dialogPending}
      onClose={onClose}
    >
      <div className="grid gap-4">
        <DialogAlert message={dialog.dialogError} />
        <div className="flex justify-end gap-3">
          <Button variant="outline" disabled={dialog.dialogPending} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" loading={dialog.dialogPending} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}

function BrowserCreationDialogs({
  location,
  folders,
  operations,
  loading,
}: Pick<DialogProps, 'location' | 'folders' | 'operations'> & { loading: boolean }) {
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
        onSubmit={(event) => {
          void upload.upload(event)
        }}
        onDrag={upload.handleUploadDrag}
        onSelectFiles={upload.selectUploadFiles}
        onRemoveFile={upload.removeUploadFile}
      />
      <CreateFolderDialog folder={folderCreation} />
    </>
  )
}

function BrowserMoveDialog({
  listing,
  folders,
  actions,
  operations,
}: Pick<DialogProps, 'listing' | 'folders' | 'actions' | 'operations'>) {
  const { files } = listing
  const { moveTarget, moveFile, closeMove } = actions
  const sourceId = useMemo(
    () => (moveTarget === null ? undefined : moveSourceFolder({ files, moveTarget })),
    [files, moveTarget],
  )
  if (moveTarget === null) return null
  return (
    <MoveDialog
      description={moveTarget.name ?? `${moveTarget.ids.length} selected files`}
      sourceId={sourceId}
      folders={folders.allFolders}
      loading={folders.foldersPending}
      error={folders.foldersError}
      retry={() => {
        void folders.loadFolders()
      }}
      onMove={moveFile}
      onCreate={operations.folderCreation.createDestination}
      onClose={closeMove}
    />
  )
}

function BrowserInviteDialog({
  menus,
  invites,
}: {
  menus: DialogProps['menus']
  invites: Operations['invites']
}) {
  const target =
    invites.targetType === 'file'
      ? (menus.activeFile?.name ?? 'file')
      : (menus.activeFolderForMenu?.name ?? 'folder')
  return (
    <Dialog
      open={invites.open}
      busy={invites.inviting}
      title="Invite Member"
      description={`Share ${target} with a team member.`}
      onClose={invites.closeInvite}
    >
      <form
        onSubmit={(event) => {
          void invites.sendInvite(event)
        }}
        className="grid gap-4"
      >
        <label className="grid gap-2 text-sm font-semibold">
          Email Address
          <Input
            type="email"
            disabled={invites.inviting}
            value={invites.email}
            onChange={(event) => invites.patch({ email: event.target.value })}
            placeholder="member@example.com"
            required
          />
        </label>
        <label htmlFor="file-invite-role" className="grid gap-2 text-sm font-semibold">
          Role
          <Select width="full" id="file-invite-role"
            value={invites.role}
            disabled={invites.inviting}
            onChange={(event) => invites.patch({ role: event.target.value })}
          >
            <option value="viewer">Can view</option>
            <option value="editor">Can edit</option>
          </Select>
        </label>
        <DialogAlert message={invites.message} />
        <div className="flex justify-end gap-3 pt-2">
          <Button type="button" variant="outline" disabled={invites.inviting} onClick={invites.closeInvite}>
            Cancel
          </Button>
          <Button type="submit" loading={invites.inviting}>Send Invite</Button>
        </div>
      </form>
    </Dialog>
  )
}

export function BrowserDialogs({
  location,
  listing,
  folders,
  menus,
  operations,
  actions,
}: DialogProps) {
  const { detailOpen, setDetailOpen, renameFile, folderRename, folderDelete, share, dialog } =
    operations
  const { activeFile } = menus
  const folderName = menus.activeFolderForMenu?.name ?? ''
  const { deleteTarget, closeDelete } = actions
  const count = deleteTarget?.ids.length ?? 0
  const name = deleteTarget?.name ?? (count === 1 ? 'the selected file' : `${count} selected files`)
  return (
    <>
      <FileDetailsDrawer open={detailOpen} file={activeFile} onClose={() => setDetailOpen(false)} />
      <BrowserCreationDialogs
        location={location}
        folders={folders}
        operations={operations}
        loading={actions.loading}
      />
      <RenameDialog target={renameFile} name={activeFile?.name} dialog={dialog} />
      <BrowserMoveDialog
        listing={listing}
        folders={folders}
        actions={actions}
        operations={operations}
      />
      <ConfirmActionDialog
        open={deleteTarget !== null}
        title={count === 1 ? 'Move file to Trash' : 'Move files to Trash'}
        description={`Move ${name} to Trash? You can restore them from Trash.`}
        dialog={dialog}
        confirmLabel="Move to Trash"
        onClose={closeDelete}
        onConfirm={operations.deleteFile.deleteFile}
      />
      <ShareLinkDialog
        sharing={share.sharing}
        onClose={share.closeShare}
        onCopy={share.copyShare}
        onMakePublic={share.makePublic}
        googleProvider={providerLabel('google_drive')}
      />
      <RenameDialog target={folderRename} name={folderName} dialog={dialog} />
      <ConfirmActionDialog
        open={folderDelete.open}
        title="Delete Folder"
        description={`Delete folder ${folderName} and its subfolders? Files inside move to Trash, where you can restore them.`}
        dialog={dialog}
        confirmLabel="Delete"
        onClose={() => folderDelete.setOpen(false)}
        onConfirm={folderDelete.deleteFolder}
      />
      <BrowserInviteDialog menus={menus} invites={operations.invites} />
    </>
  )
}
