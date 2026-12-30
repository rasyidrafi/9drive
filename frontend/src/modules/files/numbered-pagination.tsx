import { useEffect } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useSearchParams } from 'react-router'
import { Button } from '@/components/ui/button'
import { fileOrderForSort, fileSort, numberedFilePageSize } from '@/lib/file-pages'

function pageFromUrl(raw: string | null) {
  const page = Number(raw)
  return /^\d+$/.test(raw ?? '') && Number.isSafeInteger(page) && page >= 1 ? page : 1
}

function writePage(params: URLSearchParams, page: number) {
  if (page > 1) params.set('page', String(page))
  else params.delete('page')
}

export function useNumberedFileLocation(enabled: boolean) {
  const [params, setParams] = useSearchParams()
  if (!enabled) return undefined
  return {
    requestedPage: pageFromUrl(params.get('page')),
    order: fileOrderForSort(params.get('sort')),
    setOrder: (order: string) => {
      setParams(current => {
        const next = new URLSearchParams(current)
        const sort = fileSort(order)
        if (sort === 'newest') next.delete('sort')
        else next.set('sort', sort)
        writePage(next, 1)
        return next
      })
    },
  }
}

export function useRequiredNumberedFileLocation() {
  const location = useNumberedFileLocation(true)
  if (location === undefined) throw new Error('Numbered location is unavailable')
  return location
}

export function NumberedFilesPager({ requestedPage, page, total, pending, onNavigate, clearParam = 'fileId', label = 'File pages' }: {
  requestedPage: number
  page: number | undefined
  total: number
  pending: boolean
  onNavigate: () => void
  clearParam?: string
  label?: string
}) {
  const [, setParams] = useSearchParams()
  useEffect(() => {
    if (page === undefined || page === requestedPage) return
    setParams(current => {
      const next = new URLSearchParams(current)
      writePage(next, page)
      return next
    }, { replace: true, preventScrollReset: true })
  }, [page, requestedPage, setParams])

  function goTo(target: number) {
    onNavigate()
    setParams(current => {
      const next = new URLSearchParams(current)
      next.delete(clearParam)
      writePage(next, target)
      return next
    })
  }

  const current = page ?? requestedPage
  return (
    <NumberedPager
      page={current}
      total={total}
      pending={pending}
      label={label}
      pageSize={numberedFilePageSize}
      onNavigatePage={goTo}
    />
  )
}

export function NumberedPager({ page, total, pending, onNavigatePage, label, pageSize, disabled = false }: {
  page: number
  total: number
  pending: boolean
  onNavigatePage: (page: number) => void
  label: string
  pageSize: number
  disabled?: boolean
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize))
  if (!pending && total === 0) return null
  const from = (page - 1) * pageSize + 1
  const to = Math.min(total, page * pageSize)
  return (
    <nav aria-label={label} className="mt-6 flex flex-wrap items-center justify-between gap-3">
      <Button variant="outline" size="sm" disabled={disabled || pending || page <= 1} onClick={() => onNavigatePage(page - 1)}>
        <ChevronLeft size={16} aria-hidden="true" /> Previous
      </Button>
      <span role="status" className="text-sm text-dim tabular-nums">
        {pending ? `Loading page ${page}…` : `${from.toLocaleString()}–${to.toLocaleString()} of ${total.toLocaleString()} · Page ${page} of ${pages}`}
      </span>
      <Button variant="outline" size="sm" disabled={disabled || pending || page >= pages} onClick={() => onNavigatePage(page + 1)}>
        Next <ChevronRight size={16} aria-hidden="true" />
      </Button>
    </nav>
  )
}
