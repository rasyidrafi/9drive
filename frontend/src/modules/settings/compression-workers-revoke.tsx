import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { StorageNotice } from '@/modules/storage/storage-ui'
import type { useCompressionWorkerLifecycle } from './compression-workers-lifecycle'

export function CompressionRevokeDialog({
  lifecycle,
  readBlocked,
}: {
  lifecycle: ReturnType<typeof useCompressionWorkerLifecycle>
  readBlocked: boolean
}) {
  const { changingWorker, revokeTarget, revokeError, changeWorker, closeRevoke } = lifecycle
  return (
    <Dialog
      busy={Boolean(changingWorker)}
      open={Boolean(revokeTarget)}
      title="Revoke worker?"
      description="This permanently disables the worker's credentials. To reconnect it, register a new worker."
      className="storage-dialog"
      onClose={closeRevoke}
    >
      {revokeTarget && (
        <div className="storage-stack">
          <p className="storage-inset font-semibold">{revokeTarget.name}</p>
          <p className="storage-meta">
            Any job leased by this worker is released to another eligible worker. No new jobs are
            granted to it.
          </p>
          {revokeError && <StorageNotice feedback={{ text: revokeError, error: true }} />}
          <div className="storage-actions storage-actions--end">
            <Button
              type="button"
              variant="outline"
              disabled={Boolean(changingWorker)}
              onClick={closeRevoke}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={Boolean(changingWorker) || readBlocked}
              loading={changingWorker === revokeTarget.id}
              onClick={() => void changeWorker(revokeTarget, 'revoke')}
            >
              Revoke worker
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  )
}
