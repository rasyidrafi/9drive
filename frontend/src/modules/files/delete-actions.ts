import { apiFetch } from '@/lib/api'
import { discardThumbnails } from '@/lib/thumbnail-session'
import { maxFileBatch, type FileActionTarget } from './mapping'
import type { useDialogAction } from './dialog-action'

type DeleteOptions = {
  deleteTarget: FileActionTarget | null
  loadFiles: () => Promise<void>
  forgetSelection: (ids: string[]) => void
  closeDelete: () => void
  runDialogAction: ReturnType<typeof useDialogAction>['runDialogAction']
}

async function deleteFilesRequest(fileIds: string[]) {
  if (fileIds.length === 1) {
    await apiFetch(`/files/${fileIds[0]}`, { method: 'DELETE' })
    return
  }
  await apiFetch('/files/batch', { method: 'DELETE', body: JSON.stringify({ fileIds }) })
}

function validateDelete(fileIds: string[]) {
  if (fileIds.length > maxFileBatch)
    throw new Error(`Delete up to ${maxFileBatch} files at a time.`)
}

export function useDeleteFile({
  deleteTarget,
  loadFiles,
  forgetSelection,
  closeDelete,
  runDialogAction,
}: DeleteOptions) {
  function deleteFile() {
    const target = deleteTarget
    if (target === null || target.ids.length === 0) return
    void runDialogAction(async () => {
      const fileIds = target.ids
      validateDelete(fileIds)
      await deleteFilesRequest(fileIds)
      discardThumbnails(fileIds)
      closeDelete()
      forgetSelection(fileIds)
      await loadFiles()
      window.dispatchEvent(new Event('9drive:storage-changed'))
    }, { fallback: 'Failed to delete files', success: 'Moved to Trash' })
  }
  return { deleteFile }
}
