import { useEffect, useRef, useState } from 'react'
import { apiFetch } from '@/lib/api'
import type { Feedback } from '@/modules/storage/storage-feedback'
import { useToast } from '@/components/ui/toast'
import type { CompressionJob } from './compression'

type BulkAction = 'replace' | 'discard'
function bulkFeedback({
  action,
  succeeded,
  failed,
}: {
  action: BulkAction
  succeeded: number
  failed: number
}): Feedback {
  const noun = succeeded === 1 ? 'job' : 'jobs'
  if (action === 'replace') {
    return failed
      ? {
          text: succeeded
            ? `Replaced ${succeeded} ${noun}; ${failed} could not be replaced. Refresh to check the latest status.`
            : 'Could not replace the selected jobs. Refresh to check the latest status.',
          error: true,
        }
      : { text: `Replaced ${succeeded} ${noun}. Original deletion is pending.` }
  } else {
    return failed
      ? {
          text: succeeded
            ? `Kept the original for ${succeeded} ${noun}; ${failed} could not be discarded. Refresh to check the latest status.`
            : 'Could not keep the originals for the selected jobs. Refresh to check the latest status.',
          error: true,
        }
      : { text: `Kept the original for ${succeeded} ${noun}. Compressed outputs discarded.` }
  }
}
function processSelectedJobs({ ids, action }: { ids: string[]; action: BulkAction }) {
  // WHY: Keep destructive requests in selection order and record each outcome before dispatching the next.
  return ids.reduce((previous, id) => previous.then(async (summary) => {
    try {
      await apiFetch(`/compression/jobs/${encodeURIComponent(id)}/${action}`, {
        method: 'POST',
        body: JSON.stringify({}),
      })
      summary.succeeded++
    } catch {
      summary.failed++
    }
    return summary
  }), Promise.resolve({ succeeded: 0, failed: 0 }))
}
type BulkOptions = {
  jobs: CompressionJob[]
  scope: string
  reload: () => void
  setJobFeedback: (value: Feedback | null) => void
}

export function useCompressionBulk({ jobs, reload, scope, setJobFeedback }: BulkOptions) {
  const [bulkAction, setBulkAction] = useState<BulkAction | null>(null)
  const [replaceError, setReplaceError] = useState('')
  const { toast, notify } = useToast()
  const selection = useReviewSelection({ jobs, scope, setJobFeedback })
  async function runBulk(action: BulkAction) {
    if (bulkAction) return
    const selectedJobs = selection.selectedKnownJobs()
    const ids = selectedJobs.map((job) => job.id)
    if (action === 'replace' && selectedJobs.some((job) => job.partialFrames != null)) {
      selection.setBulkConfirm(false)
      setReplaceError('Incomplete output cannot replace the original. Deselect partial results before replacing.')
      return
    }
    if (!ids.length) {
      selection.setBulkConfirm(false)
      return
    }
    setBulkAction(action)
    setJobFeedback(null)
    const result = await processSelectedJobs({ ids, action })
    setBulkAction(null)
    selection.clearBulkSelection()
    const outcome = bulkFeedback({ action, ...result })
    if (!outcome.error) notify(outcome.text)
    else if (action === 'replace') setReplaceError(outcome.text)
    else setJobFeedback(outcome)
    reload()
  }
  return { ...selection, bulkAction, runBulk, toast, notify, replaceError, clearError: () => setReplaceError('') }
}

function useReviewSelection({ jobs, scope, setJobFeedback }: Omit<BulkOptions, 'reload'>) {
  const [selection, setSelection] = useState<Set<string>>(new Set())
  const [bulkConfirm, setBulkConfirm] = useState(false)
  const [selectionScope, setSelectionScope] = useState(scope)
  // WHY: Pages render one slice at a time; bulk actions still need every selected job seen so far.
  const jobsById = useRef(new Map<string, CompressionJob>())
  const jobsScope = useRef(scope)
  useEffect(() => {
    if (jobsScope.current !== scope) {
      jobsScope.current = scope
      jobsById.current = new Map()
    }
    for (const job of jobs) jobsById.current.set(job.id, job)
  }, [jobs, scope])
  if (selectionScope !== scope) {
    setSelectionScope(scope)
    clearBulkSelection()
  }
  const selectAllRef = useRef<HTMLInputElement>(null)
  const visibleReviewIds = jobs.filter((job) => job.status === 'review').map((job) => job.id)
  const selectedReviewCount = visibleReviewIds.filter((id) => selection.has(id)).length
  const allReviewSelected =
    visibleReviewIds.length > 0 && selectedReviewCount === visibleReviewIds.length

  useEffect(() => {
    if (selectAllRef.current)
      selectAllRef.current.indeterminate = selectedReviewCount > 0 && !allReviewSelected
  }, [selectedReviewCount, allReviewSelected])
  function toggleReviewJob(id: string, checked: boolean) {
    setJobFeedback(null)
    setSelection((previous) => {
      const next = new Set(previous)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  function toggleAllReview() {
    setJobFeedback(null)
    setSelection((previous) => {
      const next = new Set(previous)
      for (const id of visibleReviewIds) {
        if (allReviewSelected) next.delete(id)
        else next.add(id)
      }
      return next
    })
  }

  function clearBulkSelection() {
    setBulkConfirm(false)
    setSelection(new Set())
  }
  function selectedKnownJobs() {
    return [...jobsById.current.values()].filter((job) => selection.has(job.id))
  }
  return {
    bulkConfirm,
    selection,
    selectedKnownJobs,
    setBulkConfirm,
    visibleReviewIds,
    allReviewSelected,
    selectAllRef,
    toggleReviewJob,
    toggleAllReview,
    clearBulkSelection,
  }
}
