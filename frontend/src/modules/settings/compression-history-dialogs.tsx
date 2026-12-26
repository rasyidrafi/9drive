import { AlertTriangle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import type { CompressionJob } from './compression'
import type { useCompressionBulk } from './compression-history-bulk'
import { CompressionReview } from './compression-review'

type BulkDialogProps = { bulk: ReturnType<typeof useCompressionBulk>; readBlocked: boolean }

export function CompressionBulkDialog({ bulk, readBlocked }: BulkDialogProps) {
  const { bulkConfirm, bulkAction, selection, setBulkConfirm, runBulk } = bulk
  if (bulk.replaceError !== '') return (
    <Dialog open title="Replacement incomplete" onClose={bulk.clearError} className="storage-dialog">
      <p role="alert" className="text-danger">{bulk.replaceError}</p>
      <div className="storage-actions storage-actions--end"><Button type="button" onClick={bulk.clearError}>Close</Button></div>
    </Dialog>
  )
  return (
    <Dialog
      busy={bulkAction === 'replace'}
      open={bulkConfirm}
      title="Replace selected originals?"
      description="Only jobs still ready for review will be replaced."
      className="storage-dialog"
      onClose={() => {
        if (!bulkAction) setBulkConfirm(false)
      }}
    >
      <div className="storage-stack">
        <div className="settings-compression-warning" role="note">
          <AlertTriangle size={17} aria-hidden="true" />
          <p>
            Replacement permanently deletes originals after verification. This cannot be undone.
          </p>
        </div>
        <p className="storage-meta">
          {selection.size} selected {selection.size === 1 ? 'job' : 'jobs'} will be processed. If a
          job changed before approval, the server skips it and keeps the latest state.
        </p>
        <div className="storage-actions storage-actions--end">
          <Button
            type="button"
            variant="outline"
            disabled={bulkAction === 'replace'}
            onClick={() => setBulkConfirm(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="danger"
            loading={bulkAction === 'replace'}
            disabled={readBlocked}
            onClick={() => void runBulk('replace')}
          >
            Replace originals
          </Button>
        </div>
      </div>
    </Dialog>
  )
}

export function SelectedCompressionReview({
  reviewJob,
  closeReview,
  reviewChanged,
}: {
  reviewJob: CompressionJob
  closeReview: () => void
  reviewChanged: () => void
}) {
  return (
    <CompressionReview
      job={{
        id: reviewJob.id,
        fileId: reviewJob.fileId,
        name: reviewJob.name,
        mimeType: reviewJob.mimeType,
        outputMime: reviewJob.outputMime,
        originalBytes: reviewJob.originalBytes,
        outputBytes: reviewJob.outputBytes,
        expiresAt: reviewJob.expiresAt,
      }}
      onClose={closeReview}
      onChanged={reviewChanged}
    />
  )
}
