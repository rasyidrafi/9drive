import { createContext, useContext, useState, type ReactNode } from 'react'
import { createUploadActions, initialUploadProgress, type UploadProgressState } from '@/lib/resumable-upload'

export type { UploadProgressStatus, UploadProgressFile, UploadProgressState } from '@/lib/resumable-upload'

type UploadContextType = { uploadProgress: UploadProgressState } & ReturnType<typeof createUploadActions>

const UploadContext = createContext<UploadContextType | undefined>(undefined)

export function UploadProvider({ children }: { children: ReactNode }) {
  const [uploadProgress, setUploadProgress] = useState(initialUploadProgress)
  const [actions] = useState(() => createUploadActions(setUploadProgress, () => {
    window.dispatchEvent(new Event('9drive:storage-changed'))
    window.dispatchEvent(new Event('9drive:upload-completed'))
  }))

  return (
    <UploadContext.Provider value={{ uploadProgress, ...actions }}>
      {children}
    </UploadContext.Provider>
  )
}

export function useUpload() {
  const context = useContext(UploadContext)
  if (context === undefined) {
    throw new Error('useUpload must be used within an UploadProvider')
  }
  return context
}
