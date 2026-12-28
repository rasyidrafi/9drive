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

  const pages = Math.max(1, Math.ceil(total / numberedFilePageSize))
  const current = page ?? requestedPage
  if (!pending && total === 0) return null
  const from = (current - 1) * numberedFilePageSize + 1
  const to = Math.min(total, current * numberedFilePageSize)
  return (
    <nav aria-label={label} className="mt-6 flex flex-wrap items-center justify-between gap-3">
      <Button variant="outline" size="sm" disabled={pending || current <= 1} onClick={() => goTo(current - 1)}>
        <ChevronLeft size={16} aria-hidden="true" /> Previous
      </Button>
      <span role="status" className="text-sm text-dim tabular-nums">
        {pending ? `Loading page ${current}…` : `${from.toLocaleString()}–${to.toLocaleString()} of ${total.toLocaleString()} · Page ${current} of ${pages}`}
      </span>
      <Button variant="outline" size="sm" disabled={pending || current >= pages} onClick={() => goTo(current + 1)}>
        Next <ChevronRight size={16} aria-hidden="true" />
      </Button>
    </nav>
  )
}
