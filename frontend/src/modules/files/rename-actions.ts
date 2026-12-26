import { useState, type FormEvent } from 'react'
import { apiFetch } from '@/lib/api'
import type { FileItem } from '@/data/drive-data'
import type { useDialogAction } from './dialog-action'

type RenameOptions = {
  activeFile: FileItem | null
  loadFiles: () => Promise<void>
  runDialogAction: ReturnType<typeof useDialogAction>['runDialogAction']
}

export function useRenameFile({ activeFile, loadFiles, runDialogAction }: RenameOptions) {
  const [open, setOpen] = useState(false)
  const [value, setValue] = useState('')

  function openRename() {
    setValue(activeFile?.name ?? '')
    setOpen(true)
  }

  function renameFile(event: FormEvent) {
    event.preventDefault()
    const fileId = activeFile?.id
    if (fileId === undefined || fileId === '') return
    void runDialogAction(async () => {
      await apiFetch(`/files/${fileId}`, { method: 'PATCH', body: JSON.stringify({ name: value }) })
      setOpen(false)
      await loadFiles()
    }, { fallback: 'Failed to rename file', success: 'File renamed' })
  }

  return { open, setOpen, value, setValue, openRename, renameFile }
}
