import { useEffect, useState } from 'react'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useUpload } from '@/context/UploadContext'
import './upload-status.css'
import { CHECKPOINTS_CHANGED, getUploadOwner, pruneUploadCheckpoints } from '@/lib/upload-checkpoints'
import { UploadPanel } from '@/layouts/upload-status-panel'

const panelClass = 'fixed bottom-4 right-4 z-[70] max-h-[70dvh] w-[min(420px,calc(100vw-2rem))] overflow-auto rounded-2xl border border-line bg-surface text-sm text-ink shadow-xl'

function SavedUploads({ savedCount, visible }: { savedCount: number; visible: boolean }) {
  const { discardSavedUploads } = useUpload()
  const [hideSaved, setHideSaved] = useState(false)
  const [discarding, setDiscarding] = useState(false)
  const [discardFailed, setDiscardFailed] = useState(false)

  async function discard() {
    setDiscarding(true)
    try {
      setDiscardFailed(!(await discardSavedUploads()))
    } catch {
      setDiscardFailed(true)
    } finally {
      setDiscarding(false)
    }
  }

  if (!visible || (savedCount === 0 && !discarding) || hideSaved) return null
  return (
    <aside aria-label="Saved uploads" className={panelClass}>
      <div className="flex items-center gap-2 px-4 pt-3">
        <strong className="mr-auto">Unfinished uploads{savedCount > 0 ? ` (${savedCount})` : ''}</strong>
        <Button variant="ghost" size="icon" type="button" aria-label="Hide saved uploads" onClick={() => setHideSaved(true)}><X /></Button>
      </div>
      <div className="grid gap-2 px-4 pb-4">
        <p className="text-dim">To resume, select each original file again in the same folder and storage destination.</p>
        {discardFailed && <p role="alert" className="text-danger">Some saved uploads could not be discarded. Try again.</p>}
        <Button variant="ghost" size="sm" type="button" className="justify-self-start text-danger" disabled={discarding} onClick={() => void discard()}>
          {discarding ? 'Discarding…' : 'Discard saved uploads'}
        </Button>
      </div>
    </aside>
  )
}

export function UploadStatus() {
  const { uploadProgress: progress, getSavedUploadCount } = useUpload()
  const [savedCount, setSavedCount] = useState(getSavedUploadCount)
  const owner = getUploadOwner()

  useEffect(() => {
    const sync = () => setSavedCount(getSavedUploadCount())
    const refresh = () => {
      pruneUploadCheckpoints(owner)
      sync()
    }
    refresh()
    window.addEventListener(CHECKPOINTS_CHANGED, sync)
    window.addEventListener('focus', refresh)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(CHECKPOINTS_CHANGED, sync)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('storage', sync)
    }
  }, [owner, getSavedUploadCount])

  return <>
    <SavedUploads savedCount={savedCount} visible={!progress.open} />
    {progress.open && <UploadPanel progress={progress} />}
  </>
}
