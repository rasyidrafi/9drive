import { createContext, useContext, useState, type ReactNode } from 'react'
import { createUploadActions, initialUploadProgress, type UploadProgressState } from '@/lib/resumable-upload'
import { getUploadOwner } from '@/lib/upload-checkpoints'

export type { UploadProgressStatus, UploadProgressFile, UploadProgressState } from '@/lib/resumable-upload'

type UploadContextType = { uploadProgress: UploadProgressState } & ReturnType<typeof createUploadActions>
type OwnedUploadContext = UploadContextType & { owner: string | null }

const UploadContext = createContext<OwnedUploadContext | undefined>(undefined)

export function UploadProvider({ children }: { children: ReactNode }) {
  const [snapshot, setSnapshot] = useState({ uploadProgress: initialUploadProgress, owner: null as string | null })
  const [actions] = useState(() => createUploadActions((uploadProgress, owner) => setSnapshot({ uploadProgress, owner }), () => {
    window.dispatchEvent(new Event('9drive:storage-changed'))
    window.dispatchEvent(new Event('9drive:upload-completed'))
  }))

  return (
    <UploadContext.Provider value={{ ...snapshot, ...actions }}>
      {children}
    </UploadContext.Provider>
  )
}

export function useUpload(): UploadContextType {
  const context = useContext(UploadContext)
  if (context === undefined) {
    throw new Error('useUpload must be used within an UploadProvider')
  }
  const { owner, uploadProgress, ...actions } = context
  return { uploadProgress: owner === getUploadOwner() ? uploadProgress : initialUploadProgress, ...actions }
}
