import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react'
import { createUploadActions, initialUploadProgress, type UploadProgressState } from '@/lib/resumable-upload'
import { getUploadOwner } from '@/lib/upload-checkpoints'

export type { UploadProgressStatus, UploadProgressFile, UploadProgressState } from '@/lib/resumable-upload'

type UploadContextType = { uploadProgress: UploadProgressState } & ReturnType<typeof createUploadActions>
type OwnedUploadContext = UploadContextType & { owner: string | null }

// Keep pickers and the drive layout out of high-frequency progress renders.
const ActionsContext = createContext<ReturnType<typeof createUploadActions> | undefined>(undefined)

export function useUploadActions() {
  const actions = useContext(ActionsContext)
  if (!actions) throw new Error('useUploadActions must be used within an UploadProvider')
  return actions
}

const UploadContext = createContext<OwnedUploadContext | undefined>(undefined)

export function UploadProvider({ children }: { children: ReactNode }) {
  const [snapshot, setSnapshot] = useState({ uploadProgress: initialUploadProgress, owner: null as string | null })
  const [actions] = useState(() => {
    // A burst of completed photos should trigger one listing and quota refresh,
    // not a new set of requests for every file. Keep long batches incremental.
    let refreshScheduled = false
    return createUploadActions((uploadProgress, owner) => setSnapshot({ uploadProgress, owner }), () => {
      if (refreshScheduled) return
      refreshScheduled = true
      window.setTimeout(() => {
        refreshScheduled = false
        window.dispatchEvent(new Event('9drive:storage-changed'))
        window.dispatchEvent(new Event('9drive:upload-completed'))
      }, 350)
    })
  })

  const pending = actions.hasPendingUploads()
  useLayoutEffect(() => {
    if (!pending) return
    function warn(event: BeforeUnloadEvent) {
      if (!actions.hasPendingUploads()) return
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [actions, pending])

  return (
    <ActionsContext.Provider value={actions}>
      <UploadContext.Provider value={{ ...snapshot, ...actions }}>
        {children}
      </UploadContext.Provider>
    </ActionsContext.Provider>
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
