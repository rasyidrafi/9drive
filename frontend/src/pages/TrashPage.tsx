import { discardThumbnails } from '@/lib/thumbnail-session'
import { EmptySkeleton, useLayoutCount } from '@/components/ui/skeleton'
import { ResourceLoading } from '@/components/drive/ResourceUI'
import { EmptyState } from '@/components/ui/empty-state'
import { useLayoutEffect, useRef, useState } from 'react'
import { RotateCcw, Trash2 } from 'lucide-react'
import { PageHeader } from '@/components/drive/PageHeader'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { apiFetch, formatBytes, formatDate } from '@/lib/api'
import { runTrashBatch } from '@/lib/trash-batch'
import { useDriveListing } from '@/lib/use-drive-listing'
import { ResourceLabel, ResourceNotice, ResourceState } from '@/components/drive/ResourceUI'

type TrashFile = {
  id: string
  name: string
  mimeType: string
  sizeBytes: string
  provider: string
  deletedAt: string | null
  connectedAccount: { email: string } | null
}

type Operation = 'restore' | 'permanent'
type Failure = { fileId: string }
type Notice = { text: string; error: boolean }

function loadTrash(path: string, signal: AbortSignal) {
  return apiFetch<{ files: TrashFile[] }>(path, { signal, cache: 'no-store' }).then(({ files }) => files)
}

function providerLabel(provider: string) {
  return provider === 'google_drive' ? 'Google Drive' : provider === 's3' ? 'S3' : 'Storage'
}

export function TrashPage() {
  const listing = useDriveListing('/files/trash', loadTrash, 'Could not load Trash.')
  const [selection, setSelection] = useState<Set<string>>(() => new Set())
  const [removed, setRemoved] = useState<{ from: TrashFile[] | undefined; ids: Set<string> }>()
  const [operation, setOperation] = useState<Operation | null>(null)
  const [toDelete, setToDelete] = useState<TrashFile[]>([])
  const [notice, setNotice] = useState<Notice | null>(null)
  const selectAllRef = useRef<HTMLInputElement>(null)
  const listHeadingRef = useRef<HTMLHeadingElement>(null)

  const files = listing.data?.filter(({ id }) => !removed || removed.from !== listing.data || !removed.ids.has(id)) ?? []
  const selectedFiles = files.filter(({ id }) => selection.has(id))
  const allSelected = files.length > 0 && selectedFiles.length === files.length

  useLayoutEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = selectedFiles.length > 0 && !allSelected
  }, [selectedFiles.length, allSelected, files.length])

  function toggle(id: string) {
    setSelection((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function run(action: Operation, items: TrashFile[]) {
    if (operation || items.length === 0) return
    setOperation(action)
    setNotice(null)
    const result = await runTrashBatch(items.map(({ id }) => id), (ids) => {
      const body = JSON.stringify({ fileIds: ids })
      return action === 'restore'
        ? apiFetch<{ restoredIds: string[]; failed: Failure[] }>('/files/batch/restore', { method: 'POST', body })
        : apiFetch<{ deleted: number; failed: Failure[] }>('/files/batch/permanent', { method: 'DELETE', body })
    })

    if (action !== 'restore' && (result.succeeded || result.unconfirmed)) discardThumbnails(items.map(item => item.id))
    if (result.removedIds.length > 0) {
      setRemoved((previous) => ({
        from: listing.data,
        ids: new Set([...(previous && previous.from === listing.data ? previous.ids : []), ...result.removedIds]),
      }))
      setSelection((previous) => {
        const next = new Set(previous)
        for (const id of result.removedIds) next.delete(id)
        return next
      })
    }

    const verb = action === 'restore' ? 'Restored' : 'Permanently deleted'
    const error = result.failed > 0 || result.unconfirmed > 0
    const parts = [result.succeeded ? `${verb} ${result.succeeded} ${result.succeeded === 1 ? 'file' : 'files'}.` : 'No changes confirmed.']
    if (result.failed) parts.push(`${result.failed} failed. Check the storage account before trying again.`)
    if (result.unconfirmed) parts.push(`${result.unconfirmed} could not be confirmed. Check what remains in Trash before trying again.`)
    setNotice({ text: parts.join(' '), error })
    if (result.succeeded || result.unconfirmed) window.dispatchEvent(new Event('9drive:storage-changed'))
    await listing.reload()
    setOperation(null)
    setToDelete([])
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) listHeadingRef.current?.focus()
    })
  }

  const slots = useLayoutCount('trash', listing.data ? files.length : undefined, 3)
  const closeDelete = () => { if (!operation) setToDelete([]) }
  return (
    <>
      <PageHeader title="Trash" description="Restore deleted files to My drive or permanently remove them from storage."
        actions={selectedFiles.length > 0 ? <>
          <Button type="button" onClick={() => void run('restore', selectedFiles)} disabled={!!operation}>
            <RotateCcw aria-hidden="true" />Restore ({selectedFiles.length})
          </Button>
          <Button type="button" variant="danger" onClick={() => setToDelete(selectedFiles)} disabled={!!operation}>
            <Trash2 aria-hidden="true" />Delete permanently
          </Button>
        </> : undefined} />

      {operation === 'restore' && <p role="status" className="mb-2 text-dim">Restoring files…</p>}
      {notice && <ResourceNotice error={notice.error}>{notice.text}</ResourceNotice>}

      <section className="folio-resource-section" aria-labelledby="trash-files-heading">
        <div className="folio-resource-heading">
          <h2 id="trash-files-heading" ref={listHeadingRef} tabIndex={-1}>Deleted files</h2>
          {files.length > 0 && <label className="folio-trash-control">
            <input ref={selectAllRef} type="checkbox" checked={allSelected} disabled={!!operation} onChange={() => {
              setSelection(new Set(allSelected ? [] : files.map(({ id }) => id)))
            }} />Select all ({files.length})
            {selectedFiles.length > 0 && <span className="folio-resource-chip">{selectedFiles.length} selected</span>}
          </label>}
        </div>
        <div className="folio-resource-list" aria-busy={!!operation}>
          {listing.pending ? (slots ? <ResourceLoading trash count={slots} label="Loading Trash…" /> : <EmptySkeleton action={false} label="Loading Trash…" />) : listing.error && !listing.data
            ? <ResourceState icon={Trash2} title="Could not load Trash" error onRetry={() => void listing.reload()} />
            : <>
              {listing.error && <ResourceNotice error>Could not refresh Trash. <button type="button" className="underline" onClick={() => void listing.reload()}>Try again</button></ResourceNotice>}
              {files.length === 0 ? <EmptyState illustration="trash" title="Trash is empty" description="Files you move to Trash will appear here." />
                : <ul>{files.map((file) => <li key={file.id} className={`folio-resource-row folio-trash-row${selection.has(file.id) ? ' is-selected' : ''}`}>
                  <div>
                    <label className="folio-trash-control min-w-7 justify-center">
                      <input type="checkbox" aria-label={`Select ${file.name}`} checked={selection.has(file.id)} disabled={!!operation} onChange={() => toggle(file.id)} />
                    </label>
                    <ResourceLabel name={file.name} mimeType={file.mimeType}>
                      {formatBytes(file.sizeBytes)}{file.deletedAt && <> · Deleted <time dateTime={file.deletedAt}>{formatDate(file.deletedAt)}</time></>}
                    </ResourceLabel>
                  </div>
                  <p className="folio-resource-meta">{providerLabel(file.provider)}{file.connectedAccount?.email && <> · {file.connectedAccount.email}</>}</p>
                  <div className="folio-resource-actions">
                    <Button type="button" variant="ghost" size="sm" aria-label={`Restore ${file.name}`} onClick={() => void run('restore', [file])} disabled={!!operation}>
                      <RotateCcw size={16} aria-hidden="true" />Restore
                    </Button>
                    <Button type="button" variant="danger" size="icon" aria-label={`Permanently delete ${file.name}`} title="Delete permanently" onClick={() => setToDelete([file])} disabled={!!operation}>
                      <Trash2 size={16} aria-hidden="true" />
                    </Button>
                  </div>
                </li>)}</ul>}
            </>}
        </div>
      </section>

      {toDelete.length > 0 && <Dialog open title={toDelete.length === 1 ? 'Permanently delete this file?' : `Permanently delete ${toDelete.length} files?`}
        description="This removes the selected files from their storage accounts. This cannot be undone." onClose={closeDelete}>
        {toDelete.length === 1 && <p className="break-words font-semibold">{toDelete[0].name}</p>}
        {operation === 'permanent' && <p role="status" className="text-dim">Deleting files…</p>}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" onClick={closeDelete} disabled={!!operation}>Cancel</Button>
          <Button type="button" variant="danger" disabled={!!operation} onClick={() => void run('permanent', toDelete)}>
            <Trash2 size={16} aria-hidden="true" />Delete permanently
          </Button>
        </div>
      </Dialog>}
    </>
  )
}
