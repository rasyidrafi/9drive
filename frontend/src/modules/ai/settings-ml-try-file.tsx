import { useState } from 'react'
import type { Feedback } from '@/modules/storage/storage-feedback'
import { api } from './settings-ml-api'
import { useSnapshot } from './settings-ml-snapshot'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { CompactEmptyState } from '@/components/ui/empty-state'
import { Skeleton } from '@/components/ui/skeleton'
import { formatDate } from '@/lib/api'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { describeGrant, faceDisclosure, isExactTarget, type Target } from './machine-learning'
import { animationNotice, videoNotice } from './settings-ml-notices'

const LARGE_PREVIEW_PX = 1536
const DEFAULT_PREVIEW_PX = 384
const FILE_ID_PREFIX_LENGTH = 8

function previewSizePx(task: Target['grant']['task']): number {
  return task === 'face.analysis' || task === 'image.ocr' ? LARGE_PREVIEW_PX : DEFAULT_PREVIEW_PX
}

function useTryFile({
  target,
  video,
  onFinished,
}: {
  target: Target
  video: boolean
  onFinished: () => void
}) {
  const kind: 'image' | 'video' = video ? 'video' : 'image'
  const { data, loading, failed } = useSnapshot(video ? api.recentVideos : api.recentImages)
  const [fileId, setFileId] = useState('')
  const [faceConsent, setFaceConsent] = useState(false)
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const { task } = target.grant
  const needsConsent = task === 'face.analysis' && !faceConsent

  async function submit() {
    if (fileId === '' || saving || needsConsent) return
    setSaving(true)
    try {
      const { queued } = await api.enqueueImage(
        {
          ...target,
          faceConsent: faceConsent ? true : undefined,
          videoFaceConsent: video && faceConsent ? true : undefined,
        },
        fileId,
      )
      setFeedback({
        text:
          queued > 0
            ? `One ${kind} queued. Refresh jobs to check its status.`
            : 'No new job. This file may already have a job or may no longer be available.',
      })
      onFinished()
    } catch {
      setFeedback({
        text: 'Could not confirm queueing. Check the jobs list before retrying.',
        error: true,
      })
    } finally {
      setSaving(false)
    }
  }

  return {
    kind,
    data,
    loading,
    failed,
    fileId,
    setFileId,
    faceConsent,
    setFaceConsent,
    saving,
    feedback,
    needsConsent,
    submit,
  }
}

type TryFileState = ReturnType<typeof useTryFile>

function previewDescription(target: Target): string {
  const px = previewSizePx(target.grant.task)
  return isExactTarget(target)
    ? `Workers matching ${describeGrant(target.grant)} can receive a private preview up to ${px} px.`
    : `Any active worker with this task can receive a private preview up to ${px} px.`
}

function TryFilePicker({
  state,
  onChange,
  onResetConsent,
}: {
  state: TryFileState
  onChange: (value: string) => void
  onResetConsent: () => void
}) {
  const { kind, data, loading, failed, fileId, saving, feedback } = state
  if (loading) return <Skeleton variant="field" label={`Loading recent ${kind}s…`} />
  if (failed) return <p role="alert">Could not load Gallery.</p>
  if (data === null || data.files.length === 0)
    return (
      <CompactEmptyState
        illustration="gallery"
        title={`No ${kind}s available`}
        description="Upload a file to try this task."
      />
    )
  return (
    <label className="storage-field">
      Recent Gallery {kind}
      <select
        value={fileId}
        disabled={saving || feedback !== null}
        onChange={(event) => {
          onChange(event.target.value)
          onResetConsent()
        }}
      >
        <option value="">Choose one {kind}</option>
        {data.files.map((file) => (
          <option key={file.id} value={file.id}>
            {file.name} · {formatDate(file.galleryAt)} · {file.id.slice(0, FILE_ID_PREFIX_LENGTH)}
          </option>
        ))}
      </select>
    </label>
  )
}

function TryFileConsent({ kind, state }: { kind: 'image' | 'video'; state: TryFileState }) {
  const { fileId, saving, faceConsent, setFaceConsent } = state
  return (
    <label className="storage-check">
      <input
        type="checkbox"
        disabled={fileId === '' || saving}
        checked={faceConsent}
        onChange={(event) => setFaceConsent(event.target.checked)}
      />
      I allow biometric face analysis on this {kind}. {faceDisclosure}
    </label>
  )
}

function TryFileActions({ state, onClose }: { state: TryFileState; onClose: () => void }) {
  const { feedback, saving, fileId, needsConsent } = state
  const hasResult = feedback !== null
  return (
    <>
      <StorageNotice feedback={feedback} />
      <div className="storage-actions storage-actions--end">
        <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
          {hasResult ? 'Done' : 'Cancel'}
        </Button>
        {!hasResult && state.data !== null && state.data.files.length > 0 && (
          <Button
            type="button"
            disabled={saving || fileId === '' || needsConsent}
            onClick={() => void state.submit()}
          >
            {saving ? 'Queueing…' : 'Queue one preview'}
          </Button>
        )}
      </div>
    </>
  )
}

export function TryFile({
  target,
  video,
  onClose,
  onFinished,
}: {
  target: Target
  video: boolean
  onClose: () => void
  onFinished: () => void
}) {
  const state = useTryFile({ target, video, onFinished })
  const { task } = target.grant
  const hasFiles = state.data !== null && state.data.files.length > 0
  return (
    <Dialog
      open
      title={`Try one ${state.kind}`}
      className="storage-dialog"
      onClose={() => {
        if (!state.saving) onClose()
      }}
      description={previewDescription(target)}
    >
      <div className="storage-stack">
        <p className="storage-meta">{video ? videoNotice : animationNotice}</p>
        <TryFilePicker
          state={state}
          onChange={state.setFileId}
          onResetConsent={() => state.setFaceConsent(false)}
        />
        {hasFiles && task === 'face.analysis' && state.feedback === null && (
          <TryFileConsent kind={state.kind} state={state} />
        )}
        <TryFileActions state={state} onClose={onClose} />
      </div>
    </Dialog>
  )
}
