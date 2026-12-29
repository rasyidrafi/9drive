import { Minimize2 } from 'lucide-react'
import { createContext, useCallback, useContext, useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { useToast } from '@/components/ui/toast'
import { CompressionDialog } from './CompressionDialog'
import {
  formatCompressionQueueResult,
  canCompressFile,
  compressionMediaHint,
  type CompressionTarget,
} from './compression'

type MediaFile = { id?: string; name: string; mimeType?: string; compressed?: boolean }
const CompressionAction = createContext<(() => void) | null>(null)

export function MediaCompression({ file, children }: { file: MediaFile; children: ReactNode }) {
  const [target, setTarget] = useState<CompressionTarget | null>(null)
  const { toast, notify } = useToast()
  const { id = '', name, mimeType } = file
  const open = useCallback(() => {
    if (id !== '') setTarget({ kind: 'file', name, fileIds: [id], mimeType })
  }, [id, name, mimeType])
  return (
    <CompressionAction.Provider value={id !== '' && canCompressFile(file) ? open : null}>
      {children}
      {target && (
        <CompressionDialog
          target={target}
          onClose={() => setTarget(null)}
          onQueued={(result) => {
            setTarget(null)
            notify(formatCompressionQueueResult(result), result.queued === 0)
          }}
        />
      )}
      {toast}
    </CompressionAction.Provider>
  )
}

export function CompressShortcut() {
  const open = useContext(CompressionAction)
  if (!open) return null
  return (
    <button
      type="button"
      className="media-compress"
      aria-label="Compress media"
      title="Compress media"
      aria-haspopup="dialog"
      onClick={open}
    >
      <Minimize2 size={18} aria-hidden="true" />
    </button>
  )
}

export function CompressDetailsAction({ mimeType, name }: { mimeType?: string; name?: string }) {
  const open = useContext(CompressionAction)
  if (!open) return null
  return (
    <Button type="button" variant="outline" size="sm" className="mt-2" aria-haspopup="dialog" onClick={open}>
      <Minimize2 size={15} aria-hidden="true" />
      {compressionMediaHint({ mimeType, name }) === 'video' ? 'Compress video' : 'Compress image'}
    </Button>
  )
}
