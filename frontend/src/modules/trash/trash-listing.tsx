import { RotateCcw, Trash2 } from 'lucide-react'
import {
  ResourceLabel,
  ResourceLoading,
  ResourceNotice,
  ResourceState,
} from '@/components/drive/ResourceUI'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { EmptySkeleton } from '@/components/ui/skeleton'
import { formatBytes, formatDate } from '@/lib/api'
import type { TrashFile, useTrash } from '@/modules/trash/use-trash'

type TrashState = ReturnType<typeof useTrash>

export function TrashListing({ trash }: { trash: TrashState }) {
  const { files, listHeadingRef, selectAllRef, allSelected, selectedFiles, operation, toggleAll } =
    trash
  return (
    <section className="folio-resource-section" aria-labelledby="trash-files-heading">
      <div className="folio-resource-heading">
        <h2 id="trash-files-heading" ref={listHeadingRef} tabIndex={-1}>
          Deleted files
        </h2>
        {files.length > 0 && (
          <label className="folio-trash-control">
            <input
              ref={selectAllRef}
              type="checkbox"
              checked={allSelected}
              disabled={!!operation}
              onChange={toggleAll}
            />
            Select all ({files.length})
            {selectedFiles.length > 0 && (
              <span className="folio-resource-chip">{selectedFiles.length} selected</span>
            )}
          </label>
        )}
      </div>
      <div className="folio-resource-list" aria-busy={!!operation}>
        <TrashRows trash={trash} />
      </div>
    </section>
  )
}

function TrashRows({ trash }: { trash: TrashState }) {
  const { listing, slots, files } = trash
  const hasError = Boolean(listing.error)
  const retry = () => void listing.reload()
  if (listing.pending)
    return slots ? (
      <ResourceLoading trash count={slots} label="Loading Trash…" />
    ) : (
      <EmptySkeleton action={false} label="Loading Trash…" />
    )
  if (hasError && !listing.data)
    return <ResourceState icon={Trash2} title="Could not load Trash" error onRetry={retry} />
  return (
    <>
      {hasError && (
        <ResourceNotice error>
          Could not refresh Trash.{' '}
          <button type="button" className="underline" onClick={retry}>
            Try again
          </button>
        </ResourceNotice>
      )}
      {files.length === 0 ? (
        <EmptyState
          illustration="trash"
          title="Trash is empty"
          description="Files you move to Trash will appear here."
        />
      ) : (
        <ul>
          {files.map((file) => (
            <TrashRow key={file.id} file={file} trash={trash} />
          ))}
        </ul>
      )}
    </>
  )
}

function TrashRow({ file, trash }: { file: TrashFile; trash: TrashState }) {
  const selected = trash.selection.has(file.id)
  return (
    <li className={`folio-resource-row folio-trash-row${selected ? ' is-selected' : ''}`}>
      <div>
        <label className="folio-trash-control min-w-7 justify-center">
          <input
            type="checkbox"
            aria-label={`Select ${file.name}`}
            checked={selected}
            disabled={!!trash.operation}
            onChange={() => trash.toggle(file.id)}
          />
        </label>
        <ResourceLabel name={file.name} mimeType={file.mimeType}>
          {formatBytes(file.sizeBytes)}
          {file.deletedAt !== null && file.deletedAt !== '' && (
            <>
              {' '}
              · Deleted <time dateTime={file.deletedAt}>{formatDate(file.deletedAt)}</time>
            </>
          )}
        </ResourceLabel>
      </div>
      <p className="folio-resource-meta">
        {providerLabel(file.provider)}
        {file.connectedAccount !== null && file.connectedAccount.email !== '' && (
          <> · {file.connectedAccount.email}</>
        )}
      </p>
      <TrashRowActions file={file} trash={trash} />
    </li>
  )
}

function providerLabel(provider: string) {
  if (provider === 'google_drive') return 'Google Drive'
  return provider === 's3' ? 'S3' : 'Storage'
}

function TrashRowActions({ file, trash }: { file: TrashFile; trash: TrashState }) {
  const { operation, run, setToDelete } = trash
  return (
    <div className="folio-resource-actions">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-label={`Restore ${file.name}`}
        onClick={() => void run('restore', [file])}
        disabled={!!operation}
      >
        <RotateCcw size={16} aria-hidden="true" />
        Restore
      </Button>
      <Button
        type="button"
        variant="danger"
        size="icon"
        aria-label={`Permanently delete ${file.name}`}
        title="Delete permanently"
        onClick={() => setToDelete([file])}
        disabled={!!operation}
      >
        <Trash2 size={16} aria-hidden="true" />
      </Button>
    </div>
  )
}
