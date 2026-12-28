import { RotateCcw, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { shifted, useSelectAll, useSelectionRange } from '@/lib/collection-selection'
import { fileOrderChoices, orderResources } from '@/lib/file-pages'
import { SortPicker } from '@/modules/files/controls'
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
import '@/components/drive/folio-drive.css'

type TrashState = ReturnType<typeof useTrash>

export function TrashListing({ trash }: { trash: TrashState }) {
  const [order, setOrder] = useState('Newest first')
  const {
    files, listHeadingRef, selectAllRef, allSelected, selectedFiles, operation,
    toggleAll, clearSelection, run, setToDelete,
  } = trash
  return (
    <section className="folio-resource-section" aria-labelledby="trash-files-heading">
      <div className="folio-section">
        <h2 id="trash-files-heading" ref={listHeadingRef} tabIndex={-1}>
          Deleted files
        </h2>
        {files.length > 0 && (
          <div className="folio-tools flex-wrap">
            <SortPicker label="Sort deleted files" choices={fileOrderChoices} value={order} onChange={setOrder} />
          </div>
        )}
      </div>
      {files.length > 0 && (
        <div className="folio-selection">
          <label>
            <input
              ref={selectAllRef}
              type="checkbox"
              checked={allSelected}
              disabled={!!operation}
              onChange={toggleAll}
            />
            Select all
          </label>
          {selectedFiles.length > 0 && (
            <>
              <span>{selectedFiles.length} selected</span>
              <Button size="sm" variant="outline" disabled={!!operation} onClick={() => void run('restore', selectedFiles)}>
                <RotateCcw size={16} aria-hidden="true" /> Restore
              </Button>
              <Button size="sm" variant="danger" disabled={!!operation} onClick={() => setToDelete(selectedFiles)}>
                <Trash2 size={16} aria-hidden="true" /> Delete permanently
              </Button>
              <Button size="sm" variant="ghost" disabled={!!operation} onClick={clearSelection}>Clear</Button>
            </>
          )}
        </div>
      )}
      <div className={`folio-resource-list${files.length > 0 ? ' folio-trash-list' : ''}`} aria-busy={!!operation}>
        <TrashRows trash={trash} order={order} />
      </div>
    </section>
  )
}

function TrashRows({ trash, order }: { trash: TrashState; order: string }) {
  const { listing, slots, files } = trash
  const ordered = orderResources(files, { order, resource: file => file })
  const rangeFor = useSelectionRange(trash.selection, () => ordered.map(file => file.id))
  useSelectAll(!listing.pending && !trash.operation && files.length > 0, () => {
    if (!trash.allSelected) trash.toggleAll()
  })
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
          {ordered.map((file) => (
            <TrashRow key={file.id} file={file} trash={trash} toggle={shift => trash.toggle(file.id, rangeFor(file.id, shift))} />
          ))}
        </ul>
      )}
    </>
  )
}

function TrashRow({ file, trash, toggle }: { file: TrashFile; trash: TrashState; toggle: (shift: boolean) => void }) {
  const selected = trash.selection.has(file.id)
  return (
    <li className={`folio-resource-row folio-trash-row${selected ? ' is-selected' : ''}`}>
      <div className="relative">
        <label className="folio-trash-control">
          <input
            type="checkbox"
            aria-label={`Select ${file.name}`}
            checked={selected}
            disabled={!!trash.operation}
            onChange={event => toggle(shifted(event))}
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
        <button type="button" className="folio-trash-toggle absolute inset-y-0 end-0 cursor-pointer"
          aria-label={`Toggle selection for ${file.name}`} aria-pressed={selected}
          disabled={!!trash.operation} onClick={event => toggle(event.shiftKey)} />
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
