import { RotateCcw, Trash2 } from 'lucide-react'
import { PageHeader } from '@/components/drive/PageHeader'
import { ResourceNotice } from '@/components/drive/ResourceUI'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { TrashListing } from '@/modules/trash/trash-listing'
import { useTrash } from '@/modules/trash/use-trash'

export function TrashPage() {
  const trash = useTrash()
  const { operation, notice } = trash
  return (
    <>
      <PageHeader
        title="Trash"
        description="Restore deleted files to My drive or permanently remove them from storage."
        actions={trash.selectedFiles.length > 0 ? <SelectionActions trash={trash} /> : undefined}
      />
      {operation === 'restore' && (
        <p role="status" className="mb-2 text-dim">
          Restoring files…
        </p>
      )}
      {notice && <ResourceNotice error={notice.error}>{notice.text}</ResourceNotice>}
      <TrashListing trash={trash} />
      {trash.toast}
      <DeleteDialog trash={trash} />
    </>
  )
}

function SelectionActions({ trash }: { trash: ReturnType<typeof useTrash> }) {
  const { selectedFiles, operation, run, setToDelete } = trash
  return (
    <>
      <Button
        type="button"
        onClick={() => void run('restore', selectedFiles)}
        disabled={!!operation}
      >
        <RotateCcw aria-hidden="true" />
        Restore ({selectedFiles.length})
      </Button>
      <Button
        type="button"
        variant="danger"
        onClick={() => setToDelete(selectedFiles)}
        disabled={!!operation}
      >
        <Trash2 aria-hidden="true" />
        Delete permanently
      </Button>
    </>
  )
}

function DeleteDialog({ trash }: { trash: ReturnType<typeof useTrash> }) {
  const { toDelete, closeDelete, operation, run, deleteError } = trash
  if (toDelete.length === 0) return null
  if (deleteError) return (
    <Dialog open title="Could not confirm all deletions" onClose={closeDelete}>
      <p role="alert" className="text-danger">{deleteError}</p>
      <div className="mt-5 flex justify-end"><Button type="button" onClick={closeDelete}>Close</Button></div>
    </Dialog>
  )
  return (
    <Dialog
      open
      busy={operation === 'permanent'}
      title={
        toDelete.length === 1
          ? 'Permanently delete this file?'
          : `Permanently delete ${toDelete.length} files?`
      }
      description="This removes the selected files from their storage accounts. This cannot be undone."
      onClose={closeDelete}
    >
      {toDelete.length === 1 && <p className="break-words font-semibold">{toDelete[0].name}</p>}
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" onClick={closeDelete} disabled={!!operation}>
          Cancel
        </Button>
        <Button
          type="button"
          variant="danger"
          loading={operation === 'permanent'}
          disabled={!!operation}
          onClick={() => void run('permanent', toDelete)}
        >
          <Trash2 size={16} aria-hidden="true" />
          Delete permanently
        </Button>
      </div>
    </Dialog>
  )
}
