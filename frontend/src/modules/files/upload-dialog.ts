import { useState, type FormEvent } from 'react'
import { useUploadSelection, useUploadSubmit, type UploadEntry } from './upload'

type UploadDialogOptions = {
  activeFolderId: string | null
  loading: boolean
  setMessage: (message: string) => void
}

type UploadRequest = {
  files: File[]
  targetFolderId: string | null
  targetAccountId: string | null
}

export function useUploadDialog({ activeFolderId, loading, setMessage }: UploadDialogOptions) {
  const selection = useUploadSelection()
  const submitUpload = useUploadSubmit({ setMessage })
  const [open, setOpen] = useState(false)
  const [uploadFolderId, setUploadFolderId] = useState('')
  const [targetAccountId, setTargetAccountId] = useState('')

  async function upload(event: FormEvent) {
    event.preventDefault()
    if (loading || selection.selectedFiles.length === 0) return
    setMessage('')
    const request: UploadRequest = {
      files: selection.selectedFiles.map(({ file }) => file),
      targetFolderId: activeFolderId ?? (uploadFolderId !== '' ? uploadFolderId : null),
      targetAccountId: targetAccountId !== '' ? targetAccountId : null,
    }
    selection.clearUploadSelection()
    setUploadFolderId('')
    setTargetAccountId('')
    setOpen(false)
    await submitUpload(request)
  }

  return {
    ...selection,
    open,
    setOpen,
    uploadFolderId,
    setUploadFolderId,
    targetAccountId,
    setTargetAccountId,
    upload,
  }
}

export type { UploadEntry }
