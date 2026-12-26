import { useEffect, useEffectEvent, useState, type Ref } from 'react'
import { createPortal } from 'react-dom'
import { CloudUpload, Folder, X } from 'lucide-react'
import { useUploadActions } from '@/context/UploadContext'
import { containsDirectory, fileSelectionError, listenForFileDrops } from '@/lib/file-drop'
import './upload-drop-zone.css'

type Props = {
  folderId: string | null
  destination: string
  blocked?: string
  mediaPicker?: Ref<HTMLInputElement>
}

export function UploadDropZone({ folderId, destination, blocked, mediaPicker }: Props) {
  const { uploadFiles } = useUploadActions()
  const [dragging, setDragging] = useState(false)
  const [error, setError] = useState('')
  const reason = blocked === '' ? undefined : blocked

  async function start(files: File[]) {
    const issue = reason ?? fileSelectionError(files, !!mediaPicker)
    if (issue !== null) return setError(issue)
    setError('')
    try {
      await uploadFiles({ files, folderId, targetAccountId: null })
    } catch {
      setError('Could not start the upload. Please try again.')
    }
  }

  const handleDrop = useEffectEvent((transfer: DataTransfer) => {
    if (containsDirectory(transfer)) {
      setError('Drop individual files, not folders. Nothing was uploaded.')
      return
    }
    void start(Array.from(transfer.files))
  })

  useEffect(() => listenForFileDrops({ target: window, show: setDragging, onDrop: handleDrop }), [])

  return <>
    {mediaPicker && <input hidden type="file" ref={mediaPicker} accept="image/*,video/*" multiple onChange={event => {
      const files = Array.from(event.currentTarget.files ?? [])
      event.currentTarget.value = ''
      if (files.length) void start(files)
    }} />}
    {error !== '' && <div className="folio-drop-error" role="alert">
      {error}
      <button type="button" aria-label="Dismiss upload message" onClick={() => setError('')}><X size={18} aria-hidden="true" /></button>
    </div>}
    {dragging && createPortal(
      <div className="folio-drop" role="status" data-blocked={reason !== undefined}>
        <div className="folio-drop-target">
          <CloudUpload size={46} strokeWidth={1.5} aria-hidden="true" />
          {reason !== undefined ? <strong>{reason}</strong> : <>
            <strong>{mediaPicker ? 'Drop photos and videos to upload' : 'Drop files to upload'}</strong>
            <span><Folder size={18} aria-hidden="true" />{destination}</span>
            <small>Automatic storage routing</small>
          </>}
        </div>
      </div>, document.body)}
  </>
}
