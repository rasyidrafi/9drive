import { type RefObject, useLayoutEffect, useRef, useState } from 'react'
import { useLayoutCount } from '@/components/ui/layout-counts'
import { useToast } from '@/components/ui/toast'
import { apiFetch } from '@/lib/api'
import { fileSort } from '@/lib/file-pages'
import { discardThumbnails } from '@/lib/thumbnail-session'
import { runTrashBatch } from '@/lib/trash-batch'
import { useDriveListing } from '@/lib/use-drive-listing'

export type TrashFile = {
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
const initialTrashSlots = 3
type TrashPage = { files: TrashFile[]; nextCursor?: string | null }

function loadTrash(path: string, signal: AbortSignal) {
  return apiFetch<TrashPage>(path, { signal, cache: 'no-store' })
}

function trashNotice(action: Operation, result: Awaited<ReturnType<typeof runTrashBatch>>): Notice {
  const verb = action === 'restore' ? 'Restored' : 'Permanently deleted'
  const noun = result.succeeded === 1 ? 'file' : 'files'
  const parts = [
    result.succeeded ? `${verb} ${result.succeeded} ${noun}.` : 'No changes confirmed.',
  ]
  if (result.failed)
    parts.push(`${result.failed} failed. Check the storage account before trying again.`)
  if (result.unconfirmed)
    parts.push(
      `${result.unconfirmed} could not be confirmed. Check what remains in Trash before trying again.`,
    )
  return { text: parts.join(' '), error: result.failed > 0 || result.unconfirmed > 0 }
}

function submitTrash(action: Operation, ids: string[]) {
  const body = JSON.stringify({ fileIds: ids })
  return action === 'restore'
    ? apiFetch<{ restoredIds: string[]; failed: Failure[] }>('/files/batch/restore', {
        method: 'POST',
        body,
      })
    : apiFetch<{ deleted: number; failed: Failure[] }>('/files/batch/permanent', {
        method: 'DELETE',
        body,
      })
}

function useTrashSelection(data: TrashFile[] | undefined) {
  const [selection, setSelection] = useState<Set<string>>(() => new Set())
  const [removed, setRemoved] = useState<{ from: typeof data; ids: Set<string> }>()
  const selectAllRef = useRef<HTMLInputElement>(null)
  const files =
    data?.filter(({ id }) => !removed || removed.from !== data || !removed.ids.has(id)) ?? []
  const selectedFiles = files.filter(({ id }) => selection.has(id))
  const allSelected = files.length > 0 && selectedFiles.length === files.length

  useLayoutEffect(() => {
    if (selectAllRef.current)
      selectAllRef.current.indeterminate = selectedFiles.length > 0 && !allSelected
  }, [selectedFiles.length, allSelected, files.length])

  function toggle(id: string, range: string[] | null = null) {
    setSelection((previous) => {
      if (range) return new Set([...previous, ...range])
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function hideRemoved(ids: string[]) {
    setRemoved((previous) => ({
      from: data,
      ids: new Set([...(previous && previous.from === data ? previous.ids : []), ...ids]),
    }))
    const removedIds = new Set(ids)
    setSelection((previous) => new Set([...previous].filter((id) => !removedIds.has(id))))
  }

  const toggleAll = () => setSelection(new Set(allSelected ? [] : files.map(({ id }) => id)))
  return {
    files,
    selection,
    selectedFiles,
    allSelected,
    selectAllRef,
    toggleAll,
    clearSelection: () => setSelection(new Set()),
    toggle,
    hideRemoved,
  }
}

function restoreTrashFocus(heading: RefObject<HTMLHeadingElement | null>) {
  requestAnimationFrame(() => {
    if (document.activeElement === document.body) heading.current?.focus()
  })
}

function useTrashPage(heading: RefObject<HTMLHeadingElement | null>) {
  const [order, setOrder] = useState('Newest first')
  const [cursors, setCursors] = useState<string[]>([])
  const params = new URLSearchParams({ sort: fileSort(order) })
  const cursor = cursors.at(-1)
  if (cursor !== undefined) params.set('cursor', cursor)
  const listing = useDriveListing({ path: `/files/trash?${params}`, load: loadTrash, fallbackError: 'Could not load Trash.' })
  const selection = useTrashSelection(listing.data?.files)
  const nextCursor = listing.data?.nextCursor ?? null
  const hasNextPage = nextCursor !== null && nextCursor !== cursor

  function navigatePage(next: string[]) {
    selection.clearSelection()
    setCursors(next)
    heading.current?.focus()
  }

  function changeOrder(next: string) {
    if (next === order) return
    setOrder(next)
    navigatePage([])
  }

  return {
    listing, selection, order, changeOrder, page: cursors.length + 1, hasNextPage,
    goNext: () => { if (hasNextPage) navigatePage([...cursors, nextCursor]) },
    goPrevious: () => navigatePage(cursors.slice(0, -1)),
    goFirst: () => navigatePage([]),
  }
}

export function useTrash() {
  const listHeadingRef = useRef<HTMLHeadingElement>(null)
  const { listing, selection, ...paging } = useTrashPage(listHeadingRef)
  const [operation, setOperation] = useState<Operation | null>(null)
  const inFlight = useRef(false)
  const [toDelete, setToDelete] = useState<TrashFile[]>([])
  const [notice, setNotice] = useState<Notice | null>(null)
  const { toast, notify } = useToast()
  const [deleteError, setDeleteError] = useState('')
  const slots = useLayoutCount(
    'trash',
    { resolved: listing.data ? selection.files.length : undefined, fallback: initialTrashSlots },
  )

  function reportOutcome(action: Operation, outcome: Notice) {
    if (outcome.error) {
      if (action === 'restore') setNotice(outcome)
      else setDeleteError(outcome.text)
      return
    }
    if (action === 'permanent') setToDelete([])
    notify(outcome.text)
  }

  async function run(action: Operation, items: TrashFile[]) {
    if (inFlight.current || items.length === 0) return
    inFlight.current = true
    setOperation(action)
    setNotice(null)
    try {
      const ids = items.map(({ id }) => id)
      const result = await runTrashBatch(ids, (chunk) => submitTrash(action, chunk))
      const storageMayHaveChanged = result.succeeded > 0 || result.unconfirmed > 0
      if (action === 'permanent' && storageMayHaveChanged) discardThumbnails(ids)
      if (result.removedIds.length) selection.hideRemoved(result.removedIds)
      const outcome = trashNotice(action, result)
      if (storageMayHaveChanged) window.dispatchEvent(new Event('9drive:storage-changed'))
      await listing.reload()
      reportOutcome(action, outcome)
    } finally {
      inFlight.current = false
      setOperation(null)
      restoreTrashFocus(listHeadingRef)
    }
  }

  function closeDelete() {
    if (inFlight.current) return
    setDeleteError('')
    setToDelete([])
    restoreTrashFocus(listHeadingRef)
  }
  return {
    ...selection,
    listing,
    listHeadingRef,
    operation,
    notice,
    toast,
    deleteError,
    toDelete,
    slots,
    ...paging,
    closeDelete,
    run,
    setToDelete,
  }
}
