import { useState } from 'react'
import type { Feedback } from '@/modules/storage/storage-feedback'
import type { Target } from './machine-learning'
import { api } from './settings-ml-api'
import { useSnapshot } from './settings-ml-snapshot'

const LARGE_PREVIEW_PX = 1536
const DEFAULT_PREVIEW_PX = 384
const FILE_ID_PREFIX_LENGTH = 8

export function previewSizePx(task: Target['grant']['task']): number {
  return task === 'face.analysis' || task === 'image.ocr' ? LARGE_PREVIEW_PX : DEFAULT_PREVIEW_PX
}

export { FILE_ID_PREFIX_LENGTH }

export function useTryFile({ target, video, onFinished }: { target: Target; video: boolean; onFinished: () => void }) {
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
      const { queued } = await api.enqueueImage({ ...target, faceConsent: faceConsent ? true : undefined, videoFaceConsent: video && faceConsent ? true : undefined }, fileId)
      setFeedback({ text: queued > 0 ? `One ${kind} queued. Refresh jobs to check its status.` : 'No new job. This file may already have a job or may no longer be available.' })
      onFinished()
    } catch {
      setFeedback({ text: 'Could not confirm queueing. Check the jobs list before retrying.', error: true })
    } finally {
      setSaving(false)
    }
  }

  return { kind, data, loading, failed, fileId, setFileId, faceConsent, setFaceConsent, saving, feedback, needsConsent, submit }
}
