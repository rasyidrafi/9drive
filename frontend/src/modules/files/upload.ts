import { useCallback, useRef, useState, type DragEvent } from 'react'
import { useUploadActions } from '@/context/UploadContext'

export type UploadEntry = { id: number; file: File }

type UploadSubmitOptions = {
  files: File[]
  targetFolderId: string | null
  targetAccountId: string | null
}

export function useUploadSelection() {
  const [selectedFiles, setSelectedFiles] = useState<UploadEntry[]>([])
  const nextUploadId = useRef(0)
  const [isUploadDragging, setIsUploadDragging] = useState(false)

  const selectUploadFiles = useCallback((files: FileList | File[] | null | undefined) => {
    if (files === null || files === undefined) return
    const nextFiles = Array.from(files)
    if (nextFiles.length === 0) return
    setSelectedFiles(nextFiles.map((file) => ({ id: nextUploadId.current++, file })))
  }, [])

  const removeUploadFile = useCallback((id: number) => {
    setSelectedFiles((files) => files.filter((entry) => entry.id !== id))
  }, [])

  const clearUploadSelection = useCallback(() => {
    setSelectedFiles([])
  }, [])

  const handleUploadDrag = useCallback(
    (event: DragEvent<HTMLLabelElement>) => {
      event.preventDefault()
      event.stopPropagation()
      if (event.type === 'dragenter' || event.type === 'dragover') setIsUploadDragging(true)
      if (event.type === 'dragleave' || event.type === 'drop') setIsUploadDragging(false)
      if (event.type === 'drop') selectUploadFiles(event.dataTransfer.files)
    },
    [selectUploadFiles],
  )

  return {
    selectedFiles,
    isUploadDragging,
    selectUploadFiles,
    removeUploadFile,
    clearUploadSelection,
    handleUploadDrag,
  }
}

export function useUploadSubmit({ setMessage }: { setMessage: (message: string) => void }) {
  const { uploadFiles } = useUploadActions()
  return useCallback(
    async ({ files, targetFolderId, targetAccountId }: UploadSubmitOptions) => {
      try {
        await uploadFiles({ files, folderId: targetFolderId, targetAccountId })
      } catch (error) {
        setMessage(error instanceof Error ? error.message : 'Failed to start upload')
      }
    },
    [uploadFiles, setMessage],
  )
}
