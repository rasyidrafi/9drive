import { useState } from 'react'
import { useToast } from '@/components/ui/toast'
import type { Feedback } from '@/modules/storage/storage-feedback'
import {
  jobActions, reprocessedFeedback, type ImageJob, type JobAction, type JobStatus,
} from './machine-learning'
import { api } from './settings-ml-api'

export const JOB_CLOCK_INTERVAL_MS = 30_000
const FACE_TASK = 'face.analysis'
export const jobStatuses = ['queued', 'leased', 'completed', 'failed', 'cancelled', 'deleted'] as const
export type AiJobStatusFilter = '' | JobStatus
export type PendingJobAction = { job: ImageJob; action: JobAction }


export function jobActionLabel(action: JobAction): string {
  switch (action) {
    case 'retry': return 'Retry job'
    case 'cancel': return 'Cancel job'
    case 'reprocess': return 'Reprocess job'
    case 'deleteResult': return 'Delete result'
  }
}

export function jobStatusLabel(status: JobStatus): string {
  switch (status) {
    case 'queued': return 'Queued'
    case 'leased': return 'In progress'
    case 'completed': return 'Completed'
    case 'failed': return 'Failed'
    case 'cancelled': return 'Cancelled'
    case 'deleted': return 'Result deleted'
  }
}

export function jobCountFor(counts: Partial<Record<JobStatus, number>>, status: JobStatus): number {
  const byStatus = new Map<JobStatus, number | undefined>([
    ['queued', counts.queued], ['leased', counts.leased], ['completed', counts.completed],
    ['failed', counts.failed], ['cancelled', counts.cancelled], ['deleted', counts.deleted],
  ])
  return byStatus.get(status) ?? 0
}

export function visibleJobActions({ job, videoEnabled }: { job: ImageJob; videoEnabled: boolean }): JobAction[] {
  const actions: JobAction[] = jobActions(job.status).filter(action => action !== 'deleteResult')
  if (job.resultId !== null && job.status !== 'queued' && job.status !== 'leased') actions.push('deleteResult')
  return actions.filter(action => !job.isVideo || (videoEnabled && job.task === FACE_TASK) || action === 'cancel' || action === 'deleteResult')
}

type JobConfirmation = {
  pending: PendingJobAction
  confirmConsent: boolean
  faceConfirm: boolean
  confirmReplace: boolean
}

export function pendingConfirmDisabled({ pending, confirmConsent, faceConfirm, confirmReplace }: JobConfirmation): boolean {
  if (pending.action === 'reprocess') {
    return !confirmConsent || (pending.job.task === FACE_TASK && !faceConfirm) || (pending.job.resultId !== null && !confirmReplace)
  }
  return pending.action === 'retry' && pending.job.task === FACE_TASK && !faceConfirm
}

async function performJobAction({ job, action, confirmReplace }: PendingJobAction & { confirmReplace: boolean }): Promise<string> {
  switch (action) {
    case 'retry':
      await api.retry(job.id, {
        faceConsent: job.task === FACE_TASK ? true : undefined,
        videoFaceConsent: job.isVideo ? true : undefined,
      })
      return 'Job queued for retry.'
    case 'cancel':
      await api.cancelJob(job.id)
      return 'Queued job cancelled. It will not be processed.'
    case 'reprocess':
      await api.reprocess(job.id, {
        consent: true,
        expectedResultId: job.resultId,
        confirmReplace,
        faceConsent: job.task === FACE_TASK ? true : undefined,
        videoFaceConsent: job.isVideo ? true : undefined,
      })
      return reprocessedFeedback(job)
    case 'deleteResult':
      await api.deleteResult(job.id)
      return 'AI result deleted. The file itself was kept.'
  }
}

export function useJobActions({ reload, videoEnabled }: { reload: () => void; videoEnabled: boolean }) {
  const [busyId, setBusyId] = useState<string | null>(null)
  const { toast, notify } = useToast()
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [pending, setPending] = useState<PendingJobAction | null>(null)
  const [confirmConsent, setConfirmConsent] = useState(false)
  const [faceConfirm, setFaceConfirm] = useState(false)
  const [confirmReplace, setConfirmReplace] = useState(false)

  function openAction(job: ImageJob, action: JobAction) {
    if (busyId !== null) return
    setFeedback(null)
    setConfirmConsent(false)
    setFaceConfirm(false)
    setConfirmReplace(false)
    setPending({ job, action })
  }

  function closeAction() {
    if (busyId !== null) return
    setPending(null)
    setConfirmConsent(false)
    setFaceConfirm(false)
    setConfirmReplace(false)
  }

  async function runPending() {
    if (pending === null || busyId !== null) return
    if (pendingConfirmDisabled({ pending, confirmConsent, faceConfirm, confirmReplace })) return
    if (!visibleJobActions({ job: pending.job, videoEnabled }).includes(pending.action)) return
    const { job } = pending
    setBusyId(job.id)
    setFeedback(null)
    try {
      const text = await performJobAction({ ...pending, confirmReplace })
      notify(text)
      setPending(null)
      setConfirmConsent(false)
      setFaceConfirm(false)
      setConfirmReplace(false)
      reload()
    } catch {
      setFeedback({ text: 'That action could not be completed. Refresh the jobs list to check the current status before trying again.', error: true })
    } finally {
      setBusyId(null)
    }
  }

  return { busyId, feedback, toast, pending, confirmConsent, faceConfirm, confirmReplace, setConfirmReplace, setConfirmConsent, setFaceConfirm, openAction, closeAction, runPending }
}
