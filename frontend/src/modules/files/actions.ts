import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { apiBlob, apiFetch } from '@/lib/api'
import { saveDownload } from '@/lib/save-download'
import { openBatchDestination, saveBatchZip } from './batch-download'
import type { FileItem, FolderItem } from '@/data/drive-data'
import {
  fileWithId,
  folderWithId,
  maxFileBatch,
  type FileActionTarget,
} from './mapping'

export type { FileActionTarget }

type FileActionsOptions = {
  setMessage: (message: string) => void
  notify: (message: string, isError?: boolean) => void
  loadFiles: () => Promise<void>
  forgetSelection: (ids: string[]) => void
}

type BatchContext = {
  options: FileActionsOptions
  loading: boolean
  setLoading: (value: boolean) => void
}

type DropRequest = {
  fileId: string
  targetFolderId: string
  selectedFileIds: Set<string>
}

type MoveContext = {
  options: FileActionsOptions
  moveTarget: FileActionTarget | null
  setMoveTarget: (target: FileActionTarget | null) => void
}

function moveConfirmation(count: number) {
  return count === 1 ? 'File moved' : `${count} files moved`
}

async function performDropItem(context: BatchContext, request: DropRequest) {
  const { options, loading, setLoading } = context
  const { fileId, targetFolderId, selectedFileIds } = request
  const ids = selectedFileIds.has(fileId) ? [...selectedFileIds] : [fileId]
  if (loading) return
  if (ids.length > maxFileBatch) {
    options.setMessage(`Move up to ${maxFileBatch} files at a time.`)
    return
  }
  setLoading(true)
  options.setMessage('')
  try {
    await apiFetch('/files/batch', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileIds: ids, folderId: targetFolderId }),
    })
    options.notify(moveConfirmation(ids.length))
    void options.loadFiles()
    options.forgetSelection(ids)
  } catch (error) {
    options.setMessage(error instanceof Error ? error.message : 'Failed to move items')
  } finally {
    setLoading(false)
  }
}

async function performBatchDownload(context: BatchContext, { selectedFileIds, signal }: { selectedFileIds: Set<string>; signal: AbortSignal }) {
  const { options, loading, setLoading } = context
  const selectedIds = [...selectedFileIds]
  if (loading || selectedIds.length === 0) return
  if (selectedIds.length > maxFileBatch) {
    options.setMessage(`Download up to ${maxFileBatch} files in one ZIP.`)
    return
  }
  setLoading(true)
  options.setMessage('')
  try {
    const destination = await openBatchDestination()
    if (signal.aborted) return
    await saveBatchZip({ fileIds: selectedIds, destination, progress: options.setMessage, signal })
    options.setMessage('')
    options.forgetSelection(selectedIds)
    options.notify(destination ? 'Batch download complete.' : 'Archive download started.')
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      options.setMessage('Batch download cancelled.')
      return
    }
    options.setMessage(error instanceof Error ? error.message : 'Batch download failed')
  } finally {
    setLoading(false)
  }
}

async function performFileDownload(options: FileActionsOptions, file: FileItem | null) {
  const id = file === null ? undefined : fileWithId(file)
  if (id === undefined || file === null) return
  options.setMessage('')
  try {
    saveDownload(await apiBlob(`/files/${id}/download`, { credentials: 'omit', referrerPolicy: 'no-referrer' }), file.name)
  } catch (error) {
    options.setMessage(error instanceof Error ? error.message : 'Download failed')
  }
}

async function performMoveFile(context: MoveContext, folderId: string | null) {
  const { options, moveTarget, setMoveTarget } = context
  if (moveTarget === null || moveTarget.ids.length === 0) return
  const fileIds = moveTarget.ids
  if (fileIds.length > maxFileBatch) throw new Error(`Move up to ${maxFileBatch} files at a time.`)
  await apiFetch('/files/batch', {
    method: 'PATCH',
    body: JSON.stringify({ fileIds, folderId }),
  })
  setMoveTarget(null)
  options.forgetSelection(fileIds)
  options.notify(moveConfirmation(fileIds.length))
  await options.loadFiles()
}

async function performFileLinkCopy(options: FileActionsOptions, file: FileItem) {
  const id = fileWithId(file)
  if (id === undefined) return
  try {
    const data = await apiFetch<{ url?: string | null }>(`/files/${id}/view-url`)
    const existingUrl = typeof data.url === 'string' && data.url !== '' ? data.url : null
    const url = existingUrl ?? (await apiFetch<{ url: string }>(`/files/${id}/share`, { method: 'POST' })).url
    await navigator.clipboard.writeText(url)
    options.notify(existingUrl !== null ? 'Google Drive link copied' : 'Share link copied')
  } catch {
    options.notify('Could not copy the link. Try again or use Share link.', true)
  }
}

async function performFolderLinkCopy(options: FileActionsOptions, folder: FolderItem | null) {
  const id = folder === null ? undefined : folderWithId(folder)
  if (id === undefined || folder === null) return
  let url = `${window.location.origin}/all-files?folderId=${id}`
  if ((folder.providerFolderId ?? '') !== '') {
    url = `https://drive.google.com/open?id=${folder.providerFolderId ?? ''}`
  }
  try {
    await navigator.clipboard.writeText(url)
    options.notify('Folder link copied')
  } catch {
    options.notify('Could not copy the folder link. Check clipboard permissions.', true)
  }
}

export function useFileActions(options: FileActionsOptions) {
  const [loading, setLoading] = useState(false)
  const [batchDownloading, setBatchDownloading] = useState(false)
  const batchController = useRef<AbortController | null>(null)
  useEffect(() => () => { batchController.current?.abort() }, [])
  const [moveTarget, setMoveTarget] = useState<FileActionTarget | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<FileActionTarget | null>(null)

  const openDelete = (target: FileActionTarget) => setDeleteTarget(target)
  const closeDelete = () => setDeleteTarget(null)
  const closeMove = () => setMoveTarget(null)
  const batch = { options, loading, setLoading }

  const handleDropItem = async (request: DropRequest) => await performDropItem(batch, request)
  const downloadBatchAsZip = async (ids: Set<string>) => {
    if (batchController.current || loading || ids.size === 0 || ids.size > maxFileBatch) {
      if (ids.size > maxFileBatch) options.setMessage(`Download up to ${maxFileBatch} files in one ZIP.`)
      return
    }
    const controller = new AbortController()
    batchController.current = controller
    setBatchDownloading(true)
    try { await performBatchDownload(batch, { selectedFileIds: ids, signal: controller.signal }) }
    finally { batchController.current = null; setBatchDownloading(false) }
  }
  const downloadFile = async (file: FileItem | null) => await performFileDownload(options, file)
  const moveFile = async (folderId: string | null) =>
    await performMoveFile({ options, moveTarget, setMoveTarget }, folderId)
  const copyFileLink = async (file: FileItem) => await performFileLinkCopy(options, file)
  const copyFolderLink = async (folder: FolderItem | null) => await performFolderLinkCopy(options, folder)

  return {
    loading,
    setLoading,
    moveTarget,
    setMoveTarget,
    deleteTarget,
    setDeleteTarget,
    openDelete,
    closeDelete,
    closeMove,
    handleDropItem,
    downloadBatchAsZip,
    batchDownloading,
    cancelBatchDownload: () => batchController.current?.abort(),
    downloadFile,
    moveFile,
    copyFileLink,
    copyFolderLink,
  }
}

export function useMoveShortcut(onMove: (target: FileActionTarget) => void) {
  const move = useEffectEvent(onMove)
  useEffect(() => {
    function onOpenMoveShortcut(event: Event) {
      const file = (event as CustomEvent<FileItem | null | undefined>).detail
      if (typeof file?.id !== 'string' || !file.id) return
      move({ ids: [file.id], name: file.name })
    }
    window.addEventListener('9drive:open-move-modal', onOpenMoveShortcut)
    return () => window.removeEventListener('9drive:open-move-modal', onOpenMoveShortcut)
  }, [])
}

type DialogRunner = {
  notify: (message: string) => void
  dialogPending: boolean
  setDialogPending: (value: boolean) => void
  setDialogError: (value: string) => void
}

export function createDialogRunner({ dialogPending, setDialogPending, setDialogError, notify }: DialogRunner) {
  return async (action: () => Promise<void>, messages: { fallback: string; success: string }) => {
    if (dialogPending) return
    setDialogPending(true)
    setDialogError('')
    try {
      await action()
      notify(messages.success)
    } catch (error) {
      setDialogError(error instanceof Error ? error.message : messages.fallback)
    } finally {
      setDialogPending(false)
    }
  }
}
