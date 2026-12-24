import { Toast, useToast } from '@/components/ui/toast'
import { EmptyState } from '@/components/ui/empty-state'
import { UploadDropZone } from '@/components/drive/UploadDropZone'
import { ViewSwitch } from '@/components/ui/view-switch'
import { Skeleton } from '@/components/ui/skeleton'
import { useStarredFiles } from '@/lib/use-starred-files'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type FormEvent, type MouseEvent } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { ArrowLeft, CheckCircle, ClipboardPaste, Download, FolderInput, FolderPlus, LayoutGrid, List, Palette, RefreshCw, Scaling, Trash2, Upload, X } from 'lucide-react'
import { ToolbarSelect } from '@/components/ui/toolbar-select'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { EmptyAreaContextMenu } from '@/components/drive/EmptyAreaContextMenu'
import { FileContextMenu } from '@/components/drive/FileContextMenu'
import { FileDetailsDrawer } from '@/components/drive/FileDetailsDrawer'
import { FileGrid } from '@/components/drive/FileGrid'
import { FileTable } from '@/components/drive/FileTable'
import { FolderContextMenu } from '@/components/drive/FolderContextMenu'
import { FolderGrid, type FolderSizeScale } from '@/components/drive/FolderGrid'
import { defaultFolderColor, defaultFolderIconUrl, folderColorOptions, folderIconOptions, normalizeFolderColor } from '@/components/drive/FolderVisual'
import { PageHeader } from '@/components/drive/PageHeader'
import { Input } from '@/components/ui/input'
import { API_URL, apiBlob, apiFetch, formatBytes, formatDate } from '@/lib/api'
import { createLatestDriveRequest, driveFilesPath, hasFileFilters } from '@/lib/drive-listing'
import { createPlyr, ensurePlyr } from '@/lib/plyr'
import { getPreviewKind, officeViewerUrl } from '@/lib/preview'
import { createShareDialog } from '@/lib/share-dialog'
import { useDriveListing } from '@/lib/use-drive-listing'
import type { FileItem, FolderItem } from '@/data/drive-data'
import { useUpload } from '@/context/UploadContext'
import { useDriveLayoutActions } from '@/layouts/DriveLayout'

type BackendFile = { id: string; name: string; mimeType: string; sizeBytes: string; createdAt: string; folderId?: string | null; connectedAccount?: { email: string; provider: string }; folder?: { id: string; name: string } | null }
type BackendFolder = { id: string; name: string; color: string; iconUrl?: string | null; parentId?: string | null; providerFolderId?: string | null; updatedAt: string }
const emptyFiles: FileItem[] = []
const emptyFolders: FolderItem[] = []
const maxFileBatch = 100

type FileActionTarget = { ids: string[]; name?: string }

function saveDownload(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000)
}

function SortPicker({ label, choices, value, onChange }: {
  label: string; choices: string[]; value: string; onChange: (value: string) => void
}) {
  return (
    <ToolbarSelect aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
      {choices.map((choice) => <option key={choice}>{choice}</option>)}
    </ToolbarSelect>
  )
}

type FileViewMode = 'list' | 'grid'

function menuPosition(event: MouseEvent<HTMLElement>) {
  if (event.clientX || event.clientY) return { x: event.clientX, y: event.clientY }
  const rect = event.currentTarget.getBoundingClientRect()
  return { x: rect.left, y: rect.bottom }
}

const fileViewStorageKey = '9drive:all-files-view-mode'

function getStoredFileViewMode(): FileViewMode {
  const stored = localStorage.getItem(fileViewStorageKey)
  return stored === 'list' ? 'list' : 'grid'
}

function mimeToKind(mimeType: string): FileItem['kind'] {
  if (mimeType.startsWith('image/')) return 'image'
  if (mimeType.startsWith('video/')) return 'video'
  if (mimeType.includes('pdf')) return 'pdf'
  return 'doc'
}

function providerLabel(provider: string | undefined) {
  if (provider === 's3') return 'S3 Storage'
  return 'Google Drive'
}

function mapFile(file: BackendFile): FileItem {
  return { id: file.id, name: file.name, mimeType: file.mimeType, sizeBytes: file.sizeBytes, createdAt: file.createdAt, accountEmail: file.connectedAccount?.email, accountProvider: providerLabel(file.connectedAccount?.provider), date: formatDate(file.createdAt), size: formatBytes(file.sizeBytes), access: file.connectedAccount?.email ?? providerLabel(file.connectedAccount?.provider), kind: mimeToKind(file.mimeType), shared: 1, folderId: file.folderId, folderName: file.folder?.name }
}

function mapFolder(folder: BackendFolder): FolderItem {
  return { id: folder.id, name: folder.name, color: folder.color, iconUrl: folder.iconUrl, parentId: folder.parentId, providerFolderId: folder.providerFolderId, updated: `Updated ${formatDate(folder.updatedAt)}` }
}

async function fetchFiles(path: string, signal: AbortSignal) {
  const data = await apiFetch<{ files: BackendFile[] }>(path, { signal })
  return data.files.map(mapFile)
}

async function fetchFolders(path: string, signal: AbortSignal) {
  const data = await apiFetch<{ folders: BackendFolder[] }>(path, { signal })
  return data.folders.map(mapFolder)
}

function FolderAppearanceFields({ color, iconUrl, onColorChange, onIconChange }: { color: string; iconUrl: string; onColorChange: (color: string) => void; onIconChange: (iconUrl: string) => void }) {
  const normalizedColor = normalizeFolderColor(color)
  return (
    <div className="grid min-w-0 gap-3">
      <div role="group" aria-label="Folder color" className="flex flex-wrap items-center gap-2">
        <span className="mr-auto text-sm font-semibold">Color</span>
        {folderColorOptions.map(option => (
          <button key={option} type="button" onClick={() => onColorChange(option)} aria-pressed={normalizedColor === option}
            className="size-7 rounded-lg border border-line aria-pressed:ring-2 aria-pressed:ring-accent aria-pressed:ring-offset-1 aria-pressed:ring-offset-surface"
            style={{ backgroundColor: option }} aria-label={`Use ${option} folder color`} />
        ))}
        <label className="relative grid size-7 place-items-center rounded-lg border border-edge focus-within:outline-2 focus-within:outline-focus" title="Custom color"
          style={{ backgroundColor: folderColorOptions.includes(normalizedColor) ? undefined : normalizedColor }}>
          <Palette size={16} aria-hidden="true" />
          <input type="color" aria-label="Custom folder color" value={normalizedColor} onChange={event => onColorChange(event.target.value)} className="absolute inset-0 size-full cursor-pointer opacity-0" />
        </label>
      </div>
      <div className="min-w-0">
        <div className="mb-1 flex items-center justify-between gap-2 text-sm font-semibold">
          Icon <span className="text-xs font-normal text-dim">{folderIconOptions.find(option => option.url === iconUrl)?.label}</span>
        </div>
        <div role="group" aria-label="Folder icon" className="folio-folder-icons">
          {folderIconOptions.map(option => (
            <button key={option.url} type="button" onClick={() => onIconChange(option.url)} aria-pressed={iconUrl === option.url}
              className="grid h-9 min-w-0 place-items-center rounded-lg border border-line bg-inset hover:border-accent aria-pressed:border-accent aria-pressed:bg-selected"
              title={option.label} aria-label={`Use ${option.label} icon`}>
              <option.Icon aria-hidden="true" size={18} />
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

export function AllFilesPage({ starredOnly = false }: { starredOnly?: boolean }) {
  const { stars, loading: starsLoading, saving: starsSaving, error: starsError, reload: reloadStars, toggleStar } = useStarredFiles()
  const navigate = useNavigate()
  const { toast, notify } = useToast()
  const [searchParams, setSearchParams] = useSearchParams()
  const filtered = hasFileFilters(searchParams)
  const activeFolderId = searchParams.get('folderId') || null
  const searchQuery = searchParams.get('q')?.trim() ?? ''
  const filesPath = useMemo(() => driveFilesPath(searchParams), [searchParams])
  const { data: listing = emptyFiles, error: filesError, pending: filesPending, reload: loadFiles } = useDriveListing(filesPath, fetchFiles, 'Failed to load files')
  const files = useMemo(() => starredOnly ? listing.filter(file => file.id && stars?.has(file.id)) : listing, [listing, starredOnly, stars])
  const { data: allFolders = emptyFolders, pending: foldersPending, error: foldersError, reload: loadFolders } = useDriveListing('/folders?all=1', fetchFolders, 'Failed to load folders')
  const [uploadOpen, setUploadOpen] = useState(false)
  const [folderOpen, setFolderOpen] = useState(false)
  const [renameOpen, setRenameOpen] = useState(false)
  const [folderRenameOpen, setFolderRenameOpen] = useState(false)
  const [folderDeleteOpen, setFolderDeleteOpen] = useState(false)
  const [moveTarget, setMoveTarget] = useState<FileActionTarget | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<FileActionTarget | null>(null)
  const [previewFile, setPreviewFile] = useState<FileItem | null>(null)
  const [previewRequest] = useState(createLatestDriveRequest)
  const [detailOpen, setDetailOpen] = useState(false)
  const [share] = useState(() => createShareDialog({
    createLink: async (id, signal) => (await apiFetch<{ url: string }>(`/files/${encodeURIComponent(id)}/share`, { method: 'POST', signal })).url,
    createPublicLink: async (id, signal) => (await apiFetch<{ url?: string }>(`/files/${encodeURIComponent(id)}/public-permission`, { method: 'POST', signal })).url,
    copyLink: (url) => navigator.clipboard.writeText(url),
  }))
  const sharing = useSyncExternalStore(share.subscribe, share.getSnapshot)
  const [previewUrl, setPreviewUrl] = useState('')
  const [previewError, setPreviewError] = useState('')
  const [previewLoading, setPreviewLoading] = useState(false)
  const [selectedFiles, setSelectedFiles] = useState<File[]>([])
  const [uploadFolderId, setUploadFolderId] = useState('')
  const [moveFolderId, setMoveFolderId] = useState('')
  const [isUploadDragging, setIsUploadDragging] = useState(false)
  const [folderName, setFolderName] = useState('')
  const [folderColor, setFolderColor] = useState(defaultFolderColor)
  const [folderIconUrl, setFolderIconUrl] = useState(defaultFolderIconUrl)
  const [renameValue, setRenameValue] = useState('')
  const [folderRenameValue, setFolderRenameValue] = useState('')
  const [folderRenameColor, setFolderRenameColor] = useState(defaultFolderColor)
  const [folderRenameIconUrl, setFolderRenameIconUrl] = useState(defaultFolderIconUrl)
  const [activeFile, setActiveFile] = useState<FileItem | null>(null)
  const [activeFolderForMenu, setActiveFolderForMenu] = useState<FolderItem | null>(null)
  const [selectedFileIds, setSelectedFileIds] = useState<Set<string>>(new Set())
  const [cutFolder, setCutFolder] = useState<FolderItem | null>(null)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; file: FileItem | null }>({ x: 0, y: 0, file: null })
  const [folderContextMenu, setFolderContextMenu] = useState<{ x: number; y: number; folder: FolderItem | null }>({ x: 0, y: 0, folder: null })
  const [emptyContextMenu, setEmptyContextMenu] = useState<{ x: number; y: number; open: boolean }>({ x: 0, y: 0, open: false })
  const [message, setMessage] = useState('')
  const [dialogError, setDialogError] = useState('')
  const [dialogPending, setDialogPending] = useState(false)
  const [loading, setLoading] = useState(false)
  const [syncingDrive, setSyncingDrive] = useState(false)
  const [fileViewMode, setFileViewMode] = useState<FileViewMode>(getStoredFileViewMode)
  const { uploadFiles, uploadProgress } = useUpload()
  const uploading = uploadProgress.open && uploadProgress.status === 'uploading'
  const [inviteOpen, setInviteOpen] = useState(false)
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteRole, setInviteRole] = useState('viewer')
  const [inviteTargetType, setInviteTargetType] = useState<'file' | 'folder'>('file')
  const [inviteTargetId, setInviteTargetId] = useState('')
  const [inviteMessage, setInviteMessage] = useState('')
  const [inviting, setInviting] = useState(false)
  const previewVideoRef = useRef<HTMLVideoElement | null>(null)
  const [folderSizeScale, setFolderSizeScale] = useState<FolderSizeScale>(() => {
    const v = localStorage.getItem('9drive:folder-size')
    return (v === 'xs' || v === 'sm' || v === 'md' || v === 'lg') ? v : 'xs'
  })
  const { accounts: connectedAccounts } = useDriveLayoutActions()
  const [folderOrder, setFolderOrder] = useState('Name')
  const [fileOrder, setFileOrder] = useState('Newest first')
  const [selectedTargetAccountId, setSelectedTargetAccountId] = useState('')

  function changeFolderSize(scale: FolderSizeScale) {
    setFolderSizeScale(scale)
    localStorage.setItem('9drive:folder-size', scale)
  }

  async function handleDropItem(fileId: string, targetFolderId: string) {
    const fileIds = selectedFileIds.has(fileId) ? Array.from(selectedFileIds) : [fileId]
    if (loading) return
    if (fileIds.length > maxFileBatch) {
      setMessage(`Move up to ${maxFileBatch} files at a time.`)
      return
    }
    setLoading(true)
    setMessage('')
    try {
      await apiFetch('/files/batch', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileIds, folderId: targetFolderId })
      })
      setMessage(`Successfully moved ${fileIds.length} item(s).`)
      void loadFiles()
      forgetSelection(fileIds)
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Failed to move items')
    } finally {
      setLoading(false)
    }
  }

  useLayoutEffect(() => {
    setSelectedFileIds((selected) => selected.size ? new Set() : selected)
  }, [filesPath])

  useLayoutEffect(() => {
    setSelectedFileIds((selected) => {
      if (!selected.size) return selected
      const visible = new Set(files.map((file) => file.id))
      if ([...selected].every((id) => visible.has(id))) return selected
      return new Set([...selected].filter((id) => visible.has(id)))
    })
  }, [files])

  const openMove = useCallback((target: FileActionTarget, folderId = '') => {
    setDialogError('')
    setMoveFolderId(folderId)
    setMoveTarget(target)
  }, [])

  function openDelete(target: FileActionTarget) {
    setDialogError('')
    setDeleteTarget(target)
  }

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.repeat || event.altKey || !(event.ctrlKey || event.metaKey)) return
      if (event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable]:not([contenteditable=false])')) return
      if (event.key.toLowerCase() === 'x' && folderContextMenu.folder) {
        event.preventDefault()
        cutSelectedFolder(folderContextMenu.folder)
      }
      if (event.key.toLowerCase() === 'v' && cutFolder && !document.querySelector('dialog[open]')) {
        event.preventDefault()
        pasteFolder().catch((error) => setMessage(error instanceof Error ? error.message : 'Failed to paste folder'))
      }
    }

    function onOpenMoveShortcut(e: Event) {
      const file = (e as CustomEvent<FileItem>).detail
      if (file?.id) openMove({ ids: [file.id], name: file.name }, file.folderId ?? '')
    }

    window.addEventListener('keydown', onKey)
    window.addEventListener('9drive:open-move-modal', onOpenMoveShortcut)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('9drive:open-move-modal', onOpenMoveShortcut)
    }
  }, [folderContextMenu.folder, cutFolder, activeFolderId, openMove])

  useEffect(() => {
    if (!previewFile?.mimeType?.startsWith('video/') || !previewVideoRef.current) return undefined
    let disposed = false
    let player: { destroy: () => void } | null = null

    ensurePlyr().then(() => {
      if (disposed || !previewVideoRef.current) return
      player = createPlyr(previewVideoRef.current)
    }).catch(() => undefined)

    return () => {
      disposed = true
      player?.destroy()
    }
  }, [previewFile, previewUrl])

  useEffect(() => previewRequest.cancel, [previewRequest])
  useLayoutEffect(() => share.close, [share, filesPath])

  async function runDialogAction(action: () => Promise<void>, fallback: string) {
    if (dialogPending) return
    setDialogPending(true)
    setDialogError('')
    try {
      await action()
    } catch (error) {
      setDialogError(error instanceof Error ? error.message : fallback)
    } finally {
      setDialogPending(false)
    }
  }

  async function createFolder(event: FormEvent) {
    event.preventDefault()
    await apiFetch('/folders', { method: 'POST', body: JSON.stringify({ name: folderName, color: folderColor, iconUrl: folderIconUrl, parentId: activeFolderId ?? null }) })
    setFolderName('')
    setFolderColor(defaultFolderColor)
    setFolderIconUrl(defaultFolderIconUrl)
    setFolderOpen(false)
    await loadFolders()
  }

  async function uploadFile(event: FormEvent) {
    event.preventDefault()
    if (uploading || loading || selectedFiles.length === 0) return
    setLoading(true)
    setMessage('')

    const uploadingFiles = [...selectedFiles]
    const targetFolderId = activeFolderId || uploadFolderId || null
    const targetAccountId = selectedTargetAccountId || null

    setSelectedFiles([])
    setUploadFolderId('')
    setSelectedTargetAccountId('')
    setUploadOpen(false)

    try {
      await uploadFiles(uploadingFiles, targetFolderId, targetAccountId)
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Failed to start upload')
    } finally {
      setLoading(false)
    }
  }


  const syncGoogleDrive = useCallback(async () => {
    setSyncingDrive(true)
    setMessage('')
    try {
      const response = await apiFetch<{ results: { created: number; updated: number; deleted: number }[] }>('/files/sync-google', { method: 'POST', body: JSON.stringify({}) })

      let created = 0, updated = 0, deleted = 0
      for (const res of response.results) {
        created += res.created
        updated += res.updated
        deleted += res.deleted
      }
      const accounts = response.results.length

      setMessage(`Google Drive synced. ${created} added, ${updated} updated, ${deleted} removed across ${accounts} account${accounts === 1 ? '' : 's'}.`)
      await loadFiles()
      window.dispatchEvent(new Event('9drive:storage-changed'))
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Failed to sync Google Drive')
    } finally {
      setSyncingDrive(false)
    }
  }, [loadFiles])

  function selectUploadFiles(files: FileList | File[] | null | undefined) {
    if (!files) return
    const nextFiles = Array.from(files)
    if (nextFiles.length === 0) return
    setSelectedFiles(nextFiles)
  }

  function removeUploadFile(index: number) {
    setSelectedFiles((files) => files.filter((_, fileIndex) => fileIndex !== index))
  }

  function handleUploadDrag(event: DragEvent<HTMLLabelElement>) {
    event.preventDefault()
    event.stopPropagation()
    if (event.type === 'dragenter' || event.type === 'dragover') setIsUploadDragging(true)
    if (event.type === 'dragleave' || event.type === 'drop') setIsUploadDragging(false)
    if (event.type === 'drop') selectUploadFiles(event.dataTransfer.files)
  }



  function openContext(event: MouseEvent<HTMLElement>, file: FileItem) {
    event.preventDefault()
    event.stopPropagation()
    setActiveFile(file)
    setContextMenu({ ...menuPosition(event), file })
  }

  function toggleFileSelection(file: FileItem) {
    if (!file.id) return
    setSelectedFileIds((current) => {
      const next = new Set(current)
      if (next.has(file.id!)) next.delete(file.id!)
      else next.add(file.id!)
      return next
    })
  }

  function toggleAllVisibleFiles() {
    const visibleIds = files.map((file) => file.id).filter(Boolean) as string[]
    const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedFileIds.has(id))
    setSelectedFileIds(allSelected ? new Set() : new Set(visibleIds))
  }

  function clearSelection() {
    setSelectedFileIds(new Set())
  }

  function forgetSelection(ids: string[]) {
    setSelectedFileIds((current) => {
      if (!ids.some((id) => current.has(id))) return current
      const next = new Set(current)
      for (const id of ids) next.delete(id)
      return next
    })
  }

  function changeFileViewMode(mode: FileViewMode) {
    setFileViewMode(mode)
    localStorage.setItem(fileViewStorageKey, mode)
  }

  function openFolderMenu(event: MouseEvent<HTMLElement>, folder: FolderItem) {
    event.preventDefault()
    event.stopPropagation()
    setActiveFolderForMenu(folder)
    setFolderContextMenu({ ...menuPosition(event), folder })
  }

  function openFolder(folder: FolderItem) {
    if (!folder.id) return
    openFolderById(folder.id)
  }

  function openFolderById(folderId: string | null) {
    setSearchParams((current) => {
      const next = new URLSearchParams(current)
      if (folderId) next.set('folderId', folderId)
      else next.delete('folderId')
      return next
    })
  }

  function openEmptyContextMenu(event: MouseEvent<HTMLElement>) {
    event.preventDefault()
    setEmptyContextMenu({ x: event.clientX, y: event.clientY, open: true })
  }

  function closeFolder() {
    openFolderById(null)
  }

  function viewFile() {
    if (activeFile) openPreview(activeFile)
  }

  function openPreview(file: FileItem) {
    if (!file?.id) return
    setPreviewUrl('')
    setPreviewError('')
    setPreviewLoading(true)
    setPreviewFile(file)
    setContextMenu({ x: 0, y: 0, file: null })
    void previewRequest.run(
      async (signal) => {
        const data = await apiFetch<{ path?: string; url: string }>(`/files/${file.id}/preview-token`, { method: 'POST', signal })
        return `${API_URL}${data.path ?? new URL(data.url).pathname}`
      },
      (url) => {
        setPreviewUrl(url)
        setPreviewLoading(false)
      },
      (error) => {
        setPreviewError(error instanceof Error ? error.message : 'Failed to load preview')
        setPreviewLoading(false)
      },
    )
  }

  async function downloadFile() {
    const file = contextMenu.file
    if (!file?.id) return
    setContextMenu({ x: 0, y: 0, file: null })
    setMessage('')
    try {
      saveDownload(await apiBlob(`/files/${file.id}/download`), file.name)
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Download failed')
    }
  }

  async function downloadBatchAsZip() {
    const selectedIds = [...selectedFileIds]
    if (loading || selectedIds.length === 0) return
    if (selectedIds.length > maxFileBatch) {
      setMessage(`Download up to ${maxFileBatch} files in one ZIP.`)
      return
    }
    setLoading(true)
    setMessage('')
    try {
      const blob = await apiBlob('/files/batch-download', {
        method: 'POST',
        body: JSON.stringify({ fileIds: selectedIds }),
      })
      saveDownload(blob, '9drive-download.zip')
      forgetSelection(selectedIds)
      setMessage('Batch download complete.')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Batch download failed')
    } finally {
      setLoading(false)
    }
  }


  async function renameFile(event: FormEvent) {
    event.preventDefault()
    if (!activeFile?.id) return
    await runDialogAction(async () => {
      await apiFetch(`/files/${activeFile.id}`, { method: 'PATCH', body: JSON.stringify({ name: renameValue }) })
      setRenameOpen(false)
      await loadFiles()
    }, 'Failed to rename file')
  }

  async function moveFile(event: FormEvent) {
    event.preventDefault()
    if (!moveTarget?.ids.length) return
    await runDialogAction(async () => {
      const fileIds = moveTarget.ids
      if (fileIds.length > maxFileBatch) throw new Error(`Move up to ${maxFileBatch} files at a time.`)
      await apiFetch('/files/batch', { method: 'PATCH', body: JSON.stringify({ fileIds, folderId: moveFolderId || null }) })
      setMoveTarget(null)
      forgetSelection(fileIds)
      await loadFiles()
    }, 'Failed to move files')
  }

  async function deleteFile() {
    if (!deleteTarget?.ids.length) return
    await runDialogAction(async () => {
      const fileIds = deleteTarget.ids
      if (fileIds.length > maxFileBatch) throw new Error(`Delete up to ${maxFileBatch} files at a time.`)
      if (fileIds.length === 1) await apiFetch(`/files/${fileIds[0]}`, { method: 'DELETE' })
      else await apiFetch('/files/batch', { method: 'DELETE', body: JSON.stringify({ fileIds }) })
      setDeleteTarget(null)
      forgetSelection(fileIds)
      await loadFiles()
      window.dispatchEvent(new Event('9drive:storage-changed'))
    }, 'Failed to delete files')
  }

  function shareFile() {
    const file = contextMenu.file
    if (!file?.id) return
    setContextMenu({ x: 0, y: 0, file: null })
    setMessage('')
    void share.open({ id: file.id, name: file.name, accountProvider: file.accountProvider })
  }

  function copyShareLinkDirect() {
    const file = contextMenu.file
    setContextMenu({ x: 0, y: 0, file: null })
    if (file) void copyFileLink(file)
  }

  async function copyFileLink(file: FileItem) {
    if (!file?.id) return
    try {
      const data = await apiFetch<{ url: string | null }>(`/files/${file.id}/view-url`)
      const url = data.url || (await apiFetch<{ url: string }>(`/files/${file.id}/share`, { method: 'POST' })).url
      await navigator.clipboard.writeText(url)
      notify(data.url ? 'Google Drive link copied' : 'Share link copied')
    } catch {
      notify('Could not copy the link. Try again or use Share link.', true)
    }
  }

  async function inviteToFile() {
    if (!activeFile?.id) return
    setInviteTargetType('file')
    setInviteTargetId(activeFile.id)
    setInviteOpen(true)
    setContextMenu({ x: 0, y: 0, file: null })
  }

  async function inviteToFolder() {
    if (!activeFolderForMenu?.id) return
    setInviteTargetType('folder')
    setInviteTargetId(activeFolderForMenu.id)
    setInviteOpen(true)
    setFolderContextMenu({ x: 0, y: 0, folder: null })
  }

  async function copyFolderLink() {
    if (!activeFolderForMenu?.id) return
    let url = `${window.location.origin}/all-files?folderId=${activeFolderForMenu.id}`
    if (activeFolderForMenu.providerFolderId) {
      url = `https://drive.google.com/open?id=${activeFolderForMenu.providerFolderId}`
    }
    setFolderContextMenu({ x: 0, y: 0, folder: null })
    try {
      await navigator.clipboard.writeText(url)
      notify('Folder link copied')
    } catch {
      notify('Could not copy the folder link. Check clipboard permissions.', true)
    }
  }

  async function sendInvite(event: FormEvent) {
    event.preventDefault()
    if (!inviteTargetId) return
    setInviting(true)
    setInviteMessage('')
    try {
      await apiFetch('/invites', { method: 'POST', body: JSON.stringify({ email: inviteEmail, role: inviteRole, targetType: inviteTargetType, targetId: inviteTargetId }) })
      setInviteEmail('')
      setInviteRole('viewer')
      setInviteMessage('Invite saved. Member will appear in Shared.')
      window.dispatchEvent(new Event('9drive:invites-changed'))
    } catch (error) {
      setInviteMessage(error instanceof Error ? error.message : 'Failed to send invite')
    } finally {
      setInviting(false)
    }
  }

  async function renameFolder(event: FormEvent) {
    event.preventDefault()
    if (!activeFolderForMenu?.id) return
    await runDialogAction(async () => {
      await apiFetch(`/folders/${activeFolderForMenu.id}`, { method: 'PATCH', body: JSON.stringify({ name: folderRenameValue, color: folderRenameColor, iconUrl: folderRenameIconUrl }) })
      setFolderRenameOpen(false)
      await Promise.all([loadFolders(), loadFiles()])
    }, 'Failed to rename folder')
  }

  async function deleteFolder() {
    if (!activeFolderForMenu?.id) return
    await runDialogAction(async () => {
      await apiFetch(`/folders/${activeFolderForMenu.id}`, { method: 'DELETE' })
      setFolderDeleteOpen(false)
      await Promise.all([loadFolders(), loadFiles()])
      window.dispatchEvent(new Event('9drive:storage-changed'))
    }, 'Failed to delete folder')
  }

  function cutSelectedFolder(folder: FolderItem | null) {
    if (!folder?.id) return
    setCutFolder(folder)
    setFolderContextMenu({ x: 0, y: 0, folder: null })
    setMessage(`Folder "${folder.name}" ready to move. Open the target folder and press Ctrl+V (⌘V on Mac).`)
  }

  async function pasteFolder() {
    if (!cutFolder?.id) return
    await apiFetch(`/folders/${cutFolder.id}`, { method: 'PATCH', body: JSON.stringify({ parentId: activeFolderId ?? null }) })
    setMessage(`Folder "${cutFolder.name}" moved.`)
    setCutFolder(null)
    await loadFolders()
  }

  function closePreview() {
    previewRequest.cancel()
    setPreviewUrl('')
    setPreviewError('')
    setPreviewLoading(false)
    setPreviewFile(null)
  }

  useEffect(() => {
    function handleUploadCompleted() {
      void loadFiles()
    }
    window.addEventListener('9drive:upload-completed', handleUploadCompleted)
    return () => window.removeEventListener('9drive:upload-completed', handleUploadCompleted)
  }, [loadFiles])

  const folders = useMemo(() => {
    if (starredOnly) return emptyFolders
    const visible = allFolders.filter((folder) => (folder.parentId ?? null) === activeFolderId)
    return folderOrder === 'Name' ? visible.sort((a, b) => a.name.localeCompare(b.name)) : visible
  }, [allFolders, activeFolderId, folderOrder, starredOnly])
  const sortedFiles = useMemo(() => {
    if (fileOrder === 'Name') return [...files].sort((a, b) => a.name.localeCompare(b.name))
    if (fileOrder === 'Oldest first') return [...files].reverse()
    return files
  }, [files, fileOrder])
  const folderCounts = useMemo(() => {
    // Only the unfiltered root listing contains all files across folders.
    if (filesPath !== '/files' || filesPending || filesError) return undefined
    const counts = new Map<string, number>()
    for (const { folderId } of files) {
      if (folderId) counts.set(folderId, (counts.get(folderId) ?? 0) + 1)
    }
    return counts
  }, [files, filesPath, filesPending, filesError])
  const foldersById = useMemo(() => new Map(allFolders.map((folder) => [folder.id, folder])), [allFolders])
  const folderBreadcrumbs = useMemo(() => {
    if (!activeFolderId) return []
    const path: FolderItem[] = []
    const visited = new Set<string>()
    let current = foldersById.get(activeFolderId)
    while (current?.id && !visited.has(current.id)) {
      path.unshift(current)
      visited.add(current.id)
      current = current.parentId ? foldersById.get(current.parentId) : undefined
    }
    return path
  }, [activeFolderId, foldersById])
  const activeFolder = folderBreadcrumbs.at(-1)
  const allVisibleSelected = files.length > 0 && files.every((file) => file.id && selectedFileIds.has(file.id))
  const activePreviewKind = getPreviewKind(previewFile?.mimeType)
  const starStatus = starsSaving ? 'Saving star…' : starsLoading ? <Skeleton variant="inline" label="Loading stars…" /> : !stars ? 'Stars unavailable' : undefined
  const dialogAlert = dialogError ? <p role="alert" className="text-sm text-danger">{dialogError}</p> : null
  const fileCollection = {
    files: sortedFiles, selectedFileIds, onToggleFile: toggleFileSelection,
    onFileContextMenu: openContext, onOpen: openPreview,
  }
  const syncAction = !starredOnly && connectedAccounts.some(account => account.provider === 'google_drive') && (
    <Button variant="ghost" size="icon" title="Sync Google Drive" aria-label="Sync Google Drive" disabled={syncingDrive} onClick={syncGoogleDrive}>
      <RefreshCw className={syncingDrive ? 'animate-spin' : undefined} />
    </Button>
  )
  const driveTools = (
    <span className="folio-drive-tools">
      {syncAction}
      <ToolbarSelect aria-label="Folder and file size" icon={<Scaling size={16} />} value={folderSizeScale} onChange={(event) => changeFolderSize(event.target.value as FolderSizeScale)}>
        <option value="xs">Extra small</option><option value="sm">Small</option>
        <option value="md">Medium</option><option value="lg">Large</option>
      </ToolbarSelect>
    </span>
  )

  return (
    <>
      <div onContextMenu={starredOnly ? undefined : openEmptyContextMenu} className="min-h-[620px] w-full min-w-0">
      {toast}
      <UploadDropZone
        key={activeFolderId}
        folderId={activeFolderId}
        destination={['My drive', ...folderBreadcrumbs.map(folder => folder.name)].join(' / ')}
        blocked={starredOnly ? 'Open My drive or a folder to upload files.' : activeFolderId && !activeFolder ? 'Open an available folder before uploading.' : undefined}
      />
      {!starredOnly && activeFolderId && (
        <nav className="folio-path" aria-label="Folder path">
          <button onClick={closeFolder}><ArrowLeft size={15} />My drive</button>
          {folderBreadcrumbs.slice(0, -1).map((folder) => (
            <button key={folder.id} onClick={() => openFolder(folder)}>/ {folder.name}</button>
          ))}
        </nav>
      )}
      <PageHeader title={starredOnly ? 'Starred' : activeFolder?.name ?? (searchQuery ? 'Search results' : 'My drive')} description={starredOnly && files.length ? 'Starred files in your 9Drive account.' : undefined} actions={!starredOnly &&
        <>
          {!files.length && !folders.length && syncAction}
          <Button variant="outline" className="folio-new h-[34px] px-3 text-[13px]" aria-label="New folder" onClick={() => setFolderOpen(true)}><FolderPlus size={18} /><span>New folder</span></Button>
          <Button className="h-[34px] px-3 text-[13px]" disabled={loading} onClick={() => setUploadOpen(true)}><Upload size={18} />Upload</Button>
        </>
      } />
      {message ? <p role="status" className="mt-3 rounded-xl bg-inset p-3 text-sm text-ink">{message}</p> : null}
      {filesError && <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl bg-inset px-3 py-2">
        <p role="alert" className="text-sm text-danger">{filesError}</p>
        <Button size="sm" variant="outline" onClick={loadFiles}>Retry files</Button>
      </div>}
      {!starredOnly && foldersError && <p role="alert" className="mt-3 rounded-xl bg-inset p-3 text-sm text-danger">{foldersError}</p>}
      {starsError && <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl bg-inset px-3 py-2">
        <p role="alert" className="text-sm text-danger">{starsError}</p>
        <Button size="sm" variant="outline" onClick={reloadStars}>Retry stars</Button>
      </div>}
      {starsSaving && <p role="status" className="mt-3 text-sm text-dim">Saving star…</p>}
      {foldersPending && !starredOnly && <Skeleton variant="folders" scale={folderSizeScale} label="Loading folders…" />}
      {folders.length > 0 && (
        <section>
          <div className="folio-section">
            <h2>Folders</h2>
            <div className="folio-tools">
              {driveTools}
              <SortPicker label="Sort folders" choices={['Name', 'Last updated']} value={folderOrder} onChange={setFolderOrder} />
            </div>
          </div>
          <FolderGrid items={folders} counts={folderCounts} sizeScale={folderSizeScale} onFolderMenu={openFolderMenu} onFolderOpen={openFolder} onDropItem={handleDropItem} />
        </section>
      )}
      {files.length > 0 && <div className="folio-section">
        <h2>{!starredOnly && filesPath === '/files' && fileOrder === 'Newest first' ? 'Recent files' : 'Files'}</h2>
        <div className="folio-tools">
          {!folders.length && driveTools}
          <SortPicker label="Sort files" choices={['Newest first', 'Name', 'Oldest first']} value={fileOrder} onChange={setFileOrder} />
          <ViewSwitch label="File view" value={fileViewMode} onChange={changeFileViewMode} options={[
            { value: 'grid', label: 'Show files as grid', icon: LayoutGrid },
            { value: 'list', label: 'Show files as list', icon: List },
          ]} />
        </div>
      </div>}
      {(selectedFileIds.size > 0 || (fileViewMode === 'list' && files.length > 0)) && (
        <div className="folio-selection">
          <label><input type="checkbox" checked={allVisibleSelected} onChange={toggleAllVisibleFiles} />Select all</label>
          {selectedFileIds.size > 0 && <>
            <span>{selectedFileIds.size} selected</span>
            <Button size="sm" variant="outline" disabled={loading} onClick={downloadBatchAsZip}><Download size={16} />ZIP</Button>
            <Button size="sm" variant="outline" onClick={() => openMove({ ids: [...selectedFileIds] })}><FolderInput size={16} />Move</Button>
            <Button size="sm" variant="danger" onClick={() => openDelete({ ids: [...selectedFileIds] })}><Trash2 size={16} />Delete</Button>
            <Button size="sm" variant="ghost" onClick={clearSelection}>Clear</Button>
          </>}
        </div>
      )}
      {cutFolder ? <p className="mt-3 rounded-xl bg-inset p-3 text-sm font-semibold text-ink"><ClipboardPaste className="mr-2 inline h-4 w-4" />Cut folder: {cutFolder.name}. Press Ctrl+V (⌘V on Mac) or right-click an empty area to paste here.</p> : null}
      {files.length === 0 ? (
        filesPending || (starredOnly && !stars && starsLoading) ? <Skeleton variant={fileViewMode === 'grid' ? 'files' : 'rows'} scale={folderSizeScale} label={starredOnly ? 'Loading starred files…' : 'Loading files…'} />
        : filesError || (starredOnly && starsError) ? null
        : starredOnly && !stars ? <p role="alert" className="mt-4 text-sm text-danger">Stars are unavailable.</p>
        : !starredOnly && foldersPending ? null
        : <div className="border-t border-line">
          {filtered ? <EmptyState illustration="search"
            title={searchQuery ? `No matches for “${searchQuery}”` : 'No matching files'}
            description="Try a different name or clear your search filters."
            action={<Button type="button" onClick={() => setSearchParams(activeFolderId ? { folderId: activeFolderId } : {})}>Clear search</Button>} />
          : starredOnly ? <EmptyState illustration="starred" title="Nothing starred yet"
            description="Choose “Add star” from a file’s menu to keep it here."
            action={<Button type="button" onClick={() => navigate('/all-files')}>Browse files</Button>} />
          : <EmptyState illustration="folder"
            title={folders.length || foldersError ? 'No files here yet' : activeFolderId ? 'This folder is empty' : 'Your drive is empty'}
            description="Upload a file or create a subfolder to get started."
            action={<Button type="button" disabled={loading || uploading} onClick={() => setUploadOpen(true)}><Upload aria-hidden="true" />Upload files</Button>} />}
        </div>
      ) : fileViewMode === 'grid' ? (
        <FileGrid {...fileCollection} sizeScale={folderSizeScale} />
      ) : (
        <FileTable {...fileCollection} onCopy={copyFileLink} />
      )}
      </div>
      <EmptyAreaContextMenu x={emptyContextMenu.x} y={emptyContextMenu.y} open={emptyContextMenu.open} canPasteFolder={Boolean(cutFolder)} onClose={() => setEmptyContextMenu({ x: 0, y: 0, open: false })} onUpload={() => { if (!loading) setUploadOpen(true); setEmptyContextMenu({ x: 0, y: 0, open: false }) }} onCreateFolder={() => { setFolderOpen(true); setEmptyContextMenu({ x: 0, y: 0, open: false }) }} onPasteFolder={() => { pasteFolder().catch((error) => setMessage(error instanceof Error ? error.message : 'Failed to paste folder')); setEmptyContextMenu({ x: 0, y: 0, open: false }) }} />
      <FileContextMenu
        x={contextMenu.x} y={contextMenu.y} file={contextMenu.file}
        starred={!!contextMenu.file?.id && !!stars?.has(contextMenu.file.id)} starStatus={starStatus}
        onClose={() => setContextMenu({ x: 0, y: 0, file: null })}
        onToggleStar={() => {
          const id = contextMenu.file?.id
          if (!id) return
          setContextMenu({ x: 0, y: 0, file: null })
          void toggleStar(id)
        }}
        onView={viewFile} onDownload={downloadFile}
        onRename={() => { setDialogError(''); setRenameValue(activeFile?.name ?? ''); setRenameOpen(true); setContextMenu({ x: 0, y: 0, file: null }) }}
        onMove={() => {
          const file = contextMenu.file
          if (file?.id) openMove({ ids: [file.id], name: file.name }, file.folderId ?? '')
          setContextMenu({ x: 0, y: 0, file: null })
        }}
        onDetails={() => { setDetailOpen(true); setContextMenu({ x: 0, y: 0, file: null }) }}
        onShare={shareFile} onCopyLink={copyShareLinkDirect} onInvite={inviteToFile}
        onDelete={() => {
          const file = contextMenu.file
          if (file?.id) openDelete({ ids: [file.id], name: file.name })
          setContextMenu({ x: 0, y: 0, file: null })
        }}
      />
      <FolderContextMenu x={folderContextMenu.x} y={folderContextMenu.y} folder={folderContextMenu.folder} onClose={() => setFolderContextMenu({ x: 0, y: 0, folder: null })} onCut={() => cutSelectedFolder(activeFolderForMenu)} onRename={() => { setDialogError(''); setFolderRenameValue(activeFolderForMenu?.name ?? ''); setFolderRenameColor(normalizeFolderColor(activeFolderForMenu?.color)); setFolderRenameIconUrl(activeFolderForMenu?.iconUrl ?? defaultFolderIconUrl); setFolderRenameOpen(true); setFolderContextMenu({ x: 0, y: 0, folder: null }) }} onInvite={inviteToFolder} onCopyLink={copyFolderLink} onDelete={() => { setDialogError(''); setFolderDeleteOpen(true); setFolderContextMenu({ x: 0, y: 0, folder: null }) }} />
      <FileDetailsDrawer open={detailOpen} file={activeFile} onClose={() => setDetailOpen(false)} />

      <Dialog open={uploadOpen} title="Upload files" className="folio-compact-dialog" onClose={() => setUploadOpen(false)}>
        <form onSubmit={uploadFile} className="grid min-w-0 grid-cols-1 gap-3">
          <label onDragEnter={handleUploadDrag} onDragOver={handleUploadDrag} onDragLeave={handleUploadDrag} onDrop={handleUploadDrag} className={`relative grid min-w-0 cursor-pointer gap-1 rounded-xl border border-dashed p-3 text-center transition focus-within:outline-2 focus-within:outline-focus ${isUploadDragging ? 'border-accent bg-selected' : 'border-edge bg-inset hover:border-accent'}`}>
            <Upload className="mx-auto size-6 text-dim" />
            <span className="text-sm font-semibold">Drop files here or browse</span>
            <input type="file" className="sr-only" multiple onChange={(event) => {
              selectUploadFiles(event.currentTarget.files)
              event.currentTarget.value = ''
            }} />
          </label>
          <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-semibold">
            Storage account
            <select
              className="h-10 w-full min-w-0 max-w-full rounded-[10px] border border-edge bg-surface px-3 text-sm font-normal"
              value={selectedTargetAccountId}
              onChange={(event) => setSelectedTargetAccountId(event.target.value)}
            >
              <option value="">Automatic (Default)</option>
              {connectedAccounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.email || account.displayName || account.id} ({account.provider === 's3' ? 'S3' : 'Google Drive'})
                </option>
              ))}
            </select>
          </label>
          {activeFolderId ? <p className="rounded-xl bg-inset p-3 text-sm text-dim [overflow-wrap:anywhere]">Uploading to: <b>{activeFolder?.name ?? 'Current folder'}</b></p> : <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-semibold">Destination<select className="h-10 w-full min-w-0 max-w-full rounded-[10px] border border-edge bg-surface px-3 text-sm font-normal" value={uploadFolderId} onChange={(event) => setUploadFolderId(event.target.value)}><option value="">My drive</option>{allFolders.map((folder) => <option key={folder.id} value={folder.id}>{folder.name}</option>)}</select></label>}
          {selectedFiles.length > 0 ? <div className="grid max-h-[min(23dvh,10rem)] min-w-0 grid-cols-1 gap-2 overflow-y-auto rounded-xl bg-inset p-2 text-sm text-dim"><div className="flex items-center justify-between gap-3"><span className="font-bold text-slate-950">{selectedFiles.length} selected</span><span className="shrink-0">{formatBytes(selectedFiles.reduce((total, file) => total + file.size, 0))}</span></div>{selectedFiles.map((file, index) => <div key={`${file.name}-${file.size}-${index}`} className="flex min-w-0 items-center justify-between gap-3 rounded-lg bg-white px-3 py-2"><span className="min-w-0 flex-1 truncate" title={file.name}>{file.name}</span><span className="shrink-0 text-xs text-slate-500">{formatBytes(file.size)}</span><button type="button" className="shrink-0 text-slate-500 hover:text-red-600" onClick={() => removeUploadFile(index)} aria-label={`Remove ${file.name}`}><X className="h-4 w-4" /></button></div>)}</div> : null}
          <div className="flex flex-wrap justify-end gap-2"><Button type="button" variant="outline" onClick={() => setUploadOpen(false)}>Cancel</Button><Button disabled={uploading || loading || selectedFiles.length === 0}>{loading ? 'Uploading...' : `Upload${selectedFiles.length > 1 ? ` ${selectedFiles.length} files` : ''}`}</Button></div>
        </form>
      </Dialog>
      <Dialog open={folderOpen} title="New folder" className="folio-compact-dialog" onClose={() => setFolderOpen(false)}>
        <form onSubmit={createFolder} className="grid min-w-0 grid-cols-1 gap-3">
          <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-semibold">Folder name<Input value={folderName} onChange={(event) => setFolderName(event.target.value)} placeholder="Project Assets" required /></label>
          <FolderAppearanceFields color={folderColor} iconUrl={folderIconUrl} onColorChange={setFolderColor} onIconChange={setFolderIconUrl} />
          <div className="flex flex-wrap justify-end gap-2"><Button type="button" variant="outline" onClick={() => setFolderOpen(false)}>Cancel</Button><Button>Create folder</Button></div>
        </form>
      </Dialog>
      <Dialog open={renameOpen} title="Rename file" description={activeFile?.name} onClose={() => { if (!dialogPending) setRenameOpen(false) }}>
        <form onSubmit={renameFile} className="grid gap-4">
          <label className="grid gap-2 text-sm font-semibold">File name<Input value={renameValue} onChange={(event) => setRenameValue(event.target.value)} required maxLength={255} /></label>
          {dialogAlert}
          <div className="flex justify-end gap-3"><Button type="button" variant="outline" disabled={dialogPending} onClick={() => setRenameOpen(false)}>Cancel</Button><Button disabled={dialogPending}>Rename</Button></div>
        </form>
      </Dialog>
      <Dialog open={!!moveTarget} title="Move to folder" description={moveTarget?.name ?? `Move ${moveTarget?.ids.length ?? 0} selected files.`} onClose={() => { if (!dialogPending) setMoveTarget(null) }}>
        <form onSubmit={moveFile} className="grid gap-4">
          <label className="grid gap-2 text-sm font-semibold">Destination<select className="h-11 rounded-xl border border-edge bg-surface px-3 text-sm" value={moveFolderId} onChange={(event) => setMoveFolderId(event.target.value)}><option value="">My drive (no folder)</option>{allFolders.map((folder) => <option key={folder.id} value={folder.id}>{folder.name}</option>)}</select></label>
          {foldersError && <p role="alert" className="text-sm text-danger">{foldersError}</p>}
          {dialogAlert}
          <div className="flex justify-end gap-3"><Button type="button" variant="outline" disabled={dialogPending} onClick={() => setMoveTarget(null)}>Cancel</Button><Button disabled={dialogPending}>Move</Button></div>
        </form>
      </Dialog>
      <Dialog open={!!deleteTarget} title={deleteTarget?.ids.length === 1 ? 'Move file to Trash' : 'Move files to Trash'} description={`Move ${deleteTarget?.name ?? (deleteTarget?.ids.length === 1 ? 'the selected file' : `${deleteTarget?.ids.length ?? 0} selected files`)} to Trash? You can restore them from Trash.`} onClose={() => { if (!dialogPending) setDeleteTarget(null) }}>
        <div className="grid gap-4">
          {dialogAlert}
          <div className="flex justify-end gap-3"><Button variant="outline" disabled={dialogPending} onClick={() => setDeleteTarget(null)}>Cancel</Button><Button variant="danger" disabled={dialogPending} onClick={deleteFile}>Move to Trash</Button></div>
        </div>
      </Dialog>
      <Dialog open={!!sharing} title="Share link" description={sharing?.file.name} onClose={() => { if (!sharing?.makingPublic) share.close() }}>
        <div className="grid gap-4">
          {sharing?.pending && <p role="status" className="text-sm text-dim">Creating share link…</p>}
          {sharing?.url && <label>
            <span className="text-xs font-bold text-slate-500 block mb-1">9Drive Public Share Link (No GDrive login required)</span>
            <Input value={sharing.url} readOnly />
          </label>}
          <div className="flex justify-end gap-3">
            <Button variant="outline" disabled={sharing?.makingPublic} onClick={share.close}>Close</Button>
            {sharing?.url && <Button onClick={() => void share.copy(sharing)}>{sharing.copied ? <CheckCircle className="h-4 w-4" /> : null}{sharing.copied ? 'Copied!' : 'Copy Link'}</Button>}
          </div>
          {sharing?.copied && <Toast message="Share link copied" />}
          {sharing?.error && <p role="alert" className="text-sm text-danger">{sharing.error}</p>}

          {sharing?.url && sharing.file.accountProvider === providerLabel('google_drive') && (
            <div className="mt-4 pt-4 border-t border-slate-100 dark:border-slate-800 grid gap-3">
              <div>
                <label className="text-xs font-bold text-slate-500 block mb-1">Google Drive Direct Link (Public Access)</label>
                <p className="text-xs text-slate-500 mb-2">Allow anyone with this Google Drive link to view the file.</p>
              </div>
              {sharing.publicUrl ? (
                <div className="grid gap-2">
                  <Input value={sharing.publicUrl} aria-label="Google Drive direct link" readOnly />
                  <p className="rounded-xl bg-inset p-3 text-sm text-ink">Google Drive public link generated.</p>
                </div>
              ) : (
                <Button
                  variant="outline"
                  disabled={sharing.makingPublic}
                  onClick={() => void share.makePublic(sharing)}
                  className="w-full text-blue-700 bg-blue-50 border-blue-200 hover:bg-blue-100 dark:text-blue-400 dark:bg-blue-950/30 dark:border-blue-900/50"
                >
                  {sharing.makingPublic ? 'Making Public...' : 'Make Public (View Only) & Copy GDrive Link'}
                </Button>
              )}
            </div>
          )}
        </div>
      </Dialog>
      <Dialog open={folderRenameOpen} className="folio-compact-dialog" title="Rename folder" description={activeFolderForMenu?.name ?? ''} onClose={() => { if (!dialogPending) setFolderRenameOpen(false) }}><form onSubmit={renameFolder} className="grid gap-4"><label className="grid gap-2 text-sm font-semibold">Folder name<Input value={folderRenameValue} onChange={(event) => setFolderRenameValue(event.target.value)} required /></label><FolderAppearanceFields color={folderRenameColor} iconUrl={folderRenameIconUrl} onColorChange={setFolderRenameColor} onIconChange={setFolderRenameIconUrl} />{dialogAlert}<div className="flex justify-end gap-3"><Button type="button" variant="outline" disabled={dialogPending} onClick={() => setFolderRenameOpen(false)}>Cancel</Button><Button disabled={dialogPending}>Rename</Button></div></form></Dialog>
      <Dialog open={folderDeleteOpen} title="Delete Folder" description={`Delete folder ${activeFolderForMenu?.name ?? ''} and its subfolders? Files inside move to Trash, where you can restore them.`} onClose={() => { if (!dialogPending) setFolderDeleteOpen(false) }}><div className="grid gap-4">{dialogAlert}<div className="flex justify-end gap-3"><Button variant="outline" disabled={dialogPending} onClick={() => setFolderDeleteOpen(false)}>Cancel</Button><Button variant="danger" disabled={dialogPending} onClick={deleteFolder}>Delete</Button></div></div></Dialog>
      <Dialog open={inviteOpen} title="Invite Member" description={`Share ${inviteTargetType === 'file' ? (activeFile?.name ?? 'file') : (activeFolderForMenu?.name ?? 'folder')} with a team member.`} onClose={() => setInviteOpen(false)}>
        <form onSubmit={sendInvite} className="grid gap-4">
          <label className="grid gap-2 text-sm font-semibold">Email Address<Input type="email" value={inviteEmail} onChange={(event) => setInviteEmail(event.target.value)} placeholder="member@example.com" required /></label>
          <label className="grid gap-2 text-sm font-semibold">Role<select className="h-11 rounded-xl border border-slate-200 px-3 text-sm" value={inviteRole} onChange={(event) => setInviteRole(event.target.value)}><option value="viewer">Can view</option><option value="editor">Can edit</option></select></label>
          {inviteMessage ? <p className="rounded-xl bg-blue-50 p-3 text-sm font-semibold text-blue-700">{inviteMessage}</p> : null}
          <div className="flex justify-end gap-3 pt-2"><Button type="button" variant="outline" onClick={() => setInviteOpen(false)}>Cancel</Button><Button disabled={inviting}>{inviting ? 'Sending...' : 'Send Invite'}</Button></div>
        </form>
      </Dialog>
      <Dialog open={Boolean(previewFile)} title="File Preview" description={previewFile?.name ?? ''} onClose={closePreview} className="overflow-hidden sm:max-w-[95vw] xl:max-w-[1400px]">
        <div className="flex h-[72dvh] w-full items-center justify-center overflow-hidden rounded-xl border border-slate-200 bg-slate-50 sm:h-[80vh]">
          {previewLoading && <Skeleton variant="preview" label="Loading preview…" />}
          {previewError ? <div className="p-6 text-center text-sm text-red-600">{previewError}</div> : null}
          {!previewLoading && !previewError && activePreviewKind === 'image' && previewUrl ? <img src={previewUrl} alt={previewFile?.name ?? 'File preview'} className="max-h-full max-w-full object-contain" onError={() => setPreviewError('Failed to load preview.')} /> : null}
          {!previewLoading && !previewError && activePreviewKind === 'video' && previewUrl ? <div className="shared-video-shell"><video ref={previewVideoRef} controls playsInline preload="metadata" onError={() => setPreviewError('Failed to load preview.')}><source src={previewUrl} type={previewFile?.mimeType} /></video></div> : null}
          {!previewLoading && !previewError && activePreviewKind === 'document' && previewUrl ? <iframe src={previewUrl} title={previewFile?.name ?? 'File preview'} className="h-full w-full border-0 bg-white" /> : null}
          {!previewLoading && !previewError && activePreviewKind === 'office' && previewUrl ? <iframe src={officeViewerUrl(previewUrl)} title={previewFile?.name ?? 'File preview'} className="h-full w-full border-0 bg-white" /> : null}
          {!previewLoading && !previewError && !activePreviewKind ? <div className="p-6 text-center text-sm text-slate-500">Preview not available for this file type. Use Download instead.</div> : null}
        </div>
      </Dialog>
    </>
  )
}
