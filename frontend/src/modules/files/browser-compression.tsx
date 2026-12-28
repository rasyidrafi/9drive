import { useState, type ComponentProps } from 'react'
import { CompressionDialog } from '@/components/drive/CompressionDialog'
import {
  formatCompressionQueueResult,
  type CompressionTarget,
} from '@/components/drive/compression'
import type { FileItem, FolderItem } from '@/data/drive-data'
import type { BrowserNotify } from './browser-operations'
import { hasFileId, hasFolderId } from './mapping'
import type { useFileSelection } from './selection'

type CompressionOptions = {
  forgetSelection: ReturnType<typeof useFileSelection>['forgetSelection']
  notify: BrowserNotify
  setMessage: (message: string) => void
}

export function useBrowserCompression({ forgetSelection, notify, setMessage }: CompressionOptions) {
  const [target, setCompressionTarget] = useState<CompressionTarget | null>(null)
  const close = () => setCompressionTarget(null)
  const queued: ComponentProps<typeof CompressionDialog>['onQueued'] = (result, queuedTarget) => {
    setCompressionTarget(null)
    if (queuedTarget.kind === 'files' && result.queued > 0) forgetSelection(queuedTarget.fileIds)
    const summary = formatCompressionQueueResult(result)
    setMessage('')
    notify(summary, result.queued === 0)
  }

  function compressFile({ file, closeMenu }: { file: FileItem | null; closeMenu: () => void }) {
    if (!hasFileId(file)) return
    closeMenu()
    setCompressionTarget({ kind: 'file', name: file.name, fileIds: [file.id], mimeType: file.mimeType })
  }

  function compressFolder({
    folder,
    closeMenu,
  }: {
    folder: FolderItem | null
    closeMenu: () => void
  }) {
    if (!hasFolderId(folder)) return
    closeMenu()
    setCompressionTarget({ kind: 'folder', name: folder.name, folderIds: [folder.id] })
  }

  function compressSelectedFiles({
    loading,
    selectedFileIds,
  }: {
    loading: boolean
    selectedFileIds: ReadonlySet<string>
  }) {
    if (loading || selectedFileIds.size === 0) return
    setCompressionTarget({ kind: 'files', fileIds: [...selectedFileIds] })
  }

  return { target, close, queued, compressFile, compressFolder, compressSelectedFiles }
}

export function BrowserCompressionDialog({
  compression,
}: {
  compression: ReturnType<typeof useBrowserCompression>
}) {
  if (compression.target === null) return null
  return (
    <CompressionDialog
      target={compression.target}
      onClose={compression.close}
      onQueued={compression.queued}
    />
  )
}
