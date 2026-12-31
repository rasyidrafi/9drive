import { Select } from '@/components/ui/select'
import { AlbumLoading } from './GalleryLoading'
import { useId, useMemo, useState, type ReactNode } from 'react'
import { useLayoutCount } from '@/components/ui/layout-counts'
import { FolderMinus, FolderPlus, Images, Pencil, Plus, RotateCw, Star, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import type { GalleryMutation } from '@/lib/gallery-feed'
import type { GalleryFile } from '@/lib/gallery'
import { AlbumCover } from './AlbumCover'
import { describeSelection, galleryAlbumLabel, hasAlbumId, itemText, MAX_GALLERY_ACTION_SELECTION, normalizeAlbumName } from './gallery-actions-model'
import { createAlbumActions, useAlbums } from './gallery-actions-albums'
import { useActionDialog, type DialogKind } from './gallery-actions-dialog'
import { createSelectionActions } from './gallery-actions-selection'
import './gallery-actions.css'

export type { GalleryAlbum } from './gallery-actions-model'

export type GalleryActionsSelectedFile = GalleryFile

export type GalleryActionsProps = {
  children: ReactNode
  toolbar?: ReactNode
  selectionSummary?: ReactNode
  selected: GalleryFile[]
  albumId?: string
  onAlbumChange: (id?: string) => void
  onClear: () => void
  onRefresh: () => void
  onMutation: (change: GalleryMutation) => void
}

function isSubmittingAlbumName(dialog: DialogKind, busy: string | null): boolean {
  return (dialog === 'create' && busy === 'create-album') || (dialog === 'rename' && busy === 'rename-album')
}

function useGalleryActions({ selected, albumId, onAlbumChange, onClear, onRefresh, onMutation }: GalleryActionsProps) {
  const albumState = useAlbums()
  const { albums, setAlbums, loadAlbums } = albumState
  const currentAlbum = albums.find((album) => album.id === albumId)
  const { run, setDialog, ...actionDialog } = useActionDialog(currentAlbum)
  const { albumName } = actionDialog
  const [bulkAlbumId, setBulkAlbumId] = useState('')
  const selection = useMemo(() => describeSelection(selected), [selected])
  const dismiss = () => setDialog(null)

  const albumActions = createAlbumActions({ albumId, albumName, currentAlbum, fileIds: selection.fileIds, run, setAlbums, loadAlbums,
    dismiss,
    onDelete: (targetId) => {
      onAlbumChange(undefined)
      setBulkAlbumId((previous) => (previous === targetId ? '' : previous))
      onRefresh()
    },
  })

  const selectionActions = createSelectionActions({ ...selection, albums, albumId, bulkAlbumId, run, loadAlbums, onClear, onMutation, dismiss })

  function changeFilter(value: string) {
    onAlbumChange(value || undefined)
    setBulkAlbumId(value)
  }

  return { ...albumState, ...actionDialog, ...selection, ...albumActions, ...selectionActions, bulkAlbumId, setBulkAlbumId, currentAlbum, changeFilter }
}

type ActionsState = ReturnType<typeof useGalleryActions>

type AlbumSidebarProps = Pick<ActionsState, 'albums' | 'albumsLoading' | 'albumsError' | 'busy' | 'changeFilter' | 'openDialog' | 'loadAlbums'> & {
  albumId?: string
}

function AlbumSidebar({ albums, albumsLoading, albumsError, busy, changeFilter, openDialog, loadAlbums, albumId }: AlbumSidebarProps) {
  const hasAlbum = hasAlbumId(albumId)
  const disabled = busy !== null
  const albumSlots = useLayoutCount('albums', { resolved: albumsLoading || albumsError !== null ? undefined : albums.length, fallback: 1 })
  return (
    <aside className="gallery-albums" aria-label="Albums" aria-busy={albumsLoading || undefined}>
      <div className="album-list" role="group" aria-label="Filter by album">
        <button type="button" aria-pressed={!hasAlbum} disabled={disabled} onClick={() => changeFilter('')}>
          <Images size={19} aria-hidden="true" />All albums
        </button>
        {albumsLoading && !albums.length && albumSlots > 0 && <AlbumLoading count={albumSlots} />}
        {albums.map(album => (
          <button type="button" key={album.id} aria-pressed={album.id === albumId} disabled={disabled}
            title={galleryAlbumLabel(album)} onClick={() => changeFilter(album.id)}>
            <AlbumCover album={album} />
            <span className="truncate">{album.name}</span><small>{album.count}</small>
          </button>
        ))}
      </div>
      <button className="album-new" type="button" disabled={disabled} onClick={() => openDialog('create')}>
        <Plus size={17} aria-hidden="true" />New album
      </button>
      {hasAlbum && <div className="album-manage">
        <button type="button" disabled={disabled} onClick={() => openDialog('rename')}>
          <Pencil size={15} aria-hidden="true" />Rename album
        </button>
        <button type="button" disabled={disabled} onClick={() => openDialog('deleteAlbum')}>
          <Trash2 size={15} aria-hidden="true" />Delete album
        </button>
      </div>}
      {albumsError !== null && <div role="alert" className="gallery-actions-hint">{albumsError}
        <button type="button" disabled={disabled || albumsLoading} onClick={() => void loadAlbums()}>
          <RotateCw size={14} aria-hidden="true" />Retry
        </button>
      </div>}
    </aside>
  )
}

type SelectionControlsProps = Pick<ActionsState, 'allStarred' | 'fileIds' | 'busy' | 'toggleStarred' | 'bulkAlbumId' | 'setBulkAlbumId' | 'albums' | 'changeAlbumFiles' | 'openDialog' | 'overflow'> & { uid: string; summary?: ReactNode }

function SelectionControls({ allStarred, fileIds, busy, toggleStarred, uid, bulkAlbumId, setBulkAlbumId, albums, changeAlbumFiles, openDialog, overflow, summary }: SelectionControlsProps) {
  const disabled = fileIds.length === 0 || busy !== null
  const albumActionsDisabled = !bulkAlbumId || busy !== null
  return (
    <div className="gallery-actions-group" role="group" aria-label="Actions for selected items">
      {summary}
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-pressed={allStarred}
        title={allStarred ? 'Remove favorites from all selected items' : 'Favorite all selected items'}
        disabled={disabled}
        onClick={() => void toggleStarred()}
      >
        <Star size={15} aria-hidden="true" fill={allStarred ? 'currentColor' : 'none'} />
        {allStarred ? 'Unfavorite' : 'Favorite'}
      </Button>
      <label className="gallery-actions-sr" htmlFor={`${uid}-bulk-album`}>Album for selected items</label>
      <Select variant="sm"
        id={`${uid}-bulk-album`}
        className="gallery-actions-select"
        aria-label="Album for selected items"
        disabled={disabled}
        value={bulkAlbumId}
        onChange={(event) => setBulkAlbumId(event.target.value)}
      >
        <option value="" disabled>Choose album</option>
        {albums.map((album) => (
          <option key={album.id} value={album.id}>{galleryAlbumLabel(album)}</option>
        ))}
      </Select>
      <Button type="button" variant="outline" size="sm" disabled={albumActionsDisabled} loading={busy === 'add-to-album'} onClick={() => void changeAlbumFiles('add')}>
        <FolderPlus size={15} aria-hidden="true" />Add to album
      </Button>
      <Button type="button" variant="outline" size="sm" disabled={albumActionsDisabled} loading={busy === 'remove-to-album'} onClick={() => void changeAlbumFiles('remove')}>
        <FolderMinus size={15} aria-hidden="true" />Remove from album
      </Button>
      <Button type="button" variant="danger" size="sm" disabled={disabled} onClick={() => openDialog('trash')}>
        <Trash2 size={15} aria-hidden="true" />Move to trash
      </Button>
      {overflow && (
        <span className="gallery-actions-hint" role="status">
          Only the first {MAX_GALLERY_ACTION_SELECTION} selected items will be changed.
        </span>
      )}
    </div>
  )
}

function AlbumNameDialogs({ uid, state }: { uid: string; state: ActionsState }) {
  const { dialog, busy, currentAlbum, fileIds, albumName, setAlbumName, closeDialog, error, createAlbum, renameAlbum } = state
  const submitting = isSubmittingAlbumName(dialog, busy)
  const alert = error !== null ? <p className="gallery-actions-error" role="alert">{error}</p> : null
  const disabled = !normalizeAlbumName(albumName) || busy !== null
  return (
    <>
      <Dialog open={dialog === 'create'} busy={submitting} title="New album" description={fileIds.length ? `Selected ${itemText(fileIds.length)} will be added to the new album.` : 'Group photos and videos in an album. Originals stay in your library.'} onClose={closeDialog}>
        <form className="gallery-actions-form" onSubmit={(event) => void createAlbum(event)}>
          <label className="gallery-actions-field" htmlFor={`${uid}-new-album-name`}>
            Album name
            <Input id={`${uid}-new-album-name`} disabled={submitting} value={albumName} onChange={(event) => setAlbumName(event.target.value)} placeholder="Beach trip" maxLength={255} required />
          </label>
          {alert}
          <div className="gallery-actions-dialog-actions">
            <Button type="button" variant="outline" onClick={closeDialog} disabled={busy !== null}>Cancel</Button>
            <Button type="submit" disabled={disabled} loading={submitting}>Create album</Button>
          </div>
        </form>
      </Dialog>

      <Dialog open={dialog === 'rename'} busy={submitting} title="Rename album" description={currentAlbum ? `Rename “${currentAlbum.name}”.` : 'Rename the selected album.'} onClose={closeDialog}>
        <form className="gallery-actions-form" onSubmit={(event) => void renameAlbum(event)}>
          <label className="gallery-actions-field" htmlFor={`${uid}-rename-album-name`}>
            Album name
            <Input id={`${uid}-rename-album-name`} disabled={submitting} value={albumName} onChange={(event) => setAlbumName(event.target.value)} maxLength={255} required data-rename="name" />
          </label>
          {alert}
          <div className="gallery-actions-dialog-actions">
            <Button type="button" variant="outline" onClick={closeDialog} disabled={busy !== null}>Cancel</Button>
            <Button type="submit" disabled={disabled} loading={submitting}>Save name</Button>
          </div>
        </form>
      </Dialog>

    </>
  )
}

function RemovalDialogs({ dialog, currentAlbum, closeDialog, busy, deleteAlbum, fileIds, trashSelected, error }: ActionsState) {
  const alert = error !== null ? <p className="gallery-actions-error" role="alert">{error}</p> : null
  return (
    <>
      <Dialog open={dialog === 'deleteAlbum'} busy={busy === 'delete-album'} title="Delete album" description={`Delete album “${currentAlbum?.name ?? 'this album'}”? Photos and videos stay in your library; only the album is removed.`} onClose={closeDialog}>
        <div className="gallery-actions-form">
          {alert}
          <div className="gallery-actions-dialog-actions">
            <Button type="button" variant="outline" onClick={closeDialog} disabled={busy !== null}>Cancel</Button>
            <Button type="button" variant="danger" onClick={() => void deleteAlbum()} loading={busy === 'delete-album'} disabled={busy !== null}>Delete album</Button>
          </div>
        </div>
      </Dialog>

      <Dialog open={dialog === 'trash'} busy={busy === 'trash'} title="Move to trash" description={`Move ${itemText(fileIds.length)} to Trash? You can restore them from Trash.`} onClose={closeDialog}>
        <div className="gallery-actions-form">
          {alert}
          <div className="gallery-actions-dialog-actions">
            <Button type="button" variant="outline" onClick={closeDialog} disabled={busy !== null}>Cancel</Button>
            <Button type="button" variant="danger" onClick={() => void trashSelected()} loading={busy === 'trash'} disabled={!fileIds.length || busy !== null}>Move to trash</Button>
          </div>
        </div>
      </Dialog>
    </>
  )
}

export function GalleryActions(props: GalleryActionsProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const state = useGalleryActions(props)
  return (
    <div className="gallery-workspace">
      <AlbumSidebar {...state} albumId={props.albumId} />
      <div className="gallery-content">
        {props.toolbar}
        {props.selected.length > 0 && <SelectionControls {...state} uid={uid} summary={props.selectionSummary} />}
        {props.children}
      </div>
      {state.toast}
      <AlbumNameDialogs uid={uid} state={state} />
      <RemovalDialogs {...state} />
    </div>
  )
}
