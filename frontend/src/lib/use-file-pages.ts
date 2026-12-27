import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createLatestDriveRequest } from '@/lib/drive-listing'
import { appendFilePage, type FilePage } from '@/lib/file-pages'
import { useDriveListing } from '@/lib/use-drive-listing'

type FilePagesOptions<T> = {
  path: string | null
  counts: boolean
  load: (url: string, signal: AbortSignal) => Promise<FilePage<T>>
}

function usePageSentinel(enabled: boolean, loadMore: () => void) {
  const sentinel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const node = sentinel.current
    if (!node || !enabled || !('IntersectionObserver' in window)) return
    let active = true
    const observer = new IntersectionObserver(([entry]) => {
      if (active && entry.isIntersecting) loadMore()
    }, { rootMargin: '800px' })
    observer.observe(node)
    return () => { active = false; observer.disconnect() }
  }, [enabled, loadMore])
  return sentinel
}

function firstPagePath(path: string | null, counts: boolean) {
  return path !== null && path !== '' && counts ? `${path}&folderCounts=1` : path
}

function canObserveNextPage({ cursor, pending, error }: { cursor: string; pending?: boolean; error?: string }) {
  return cursor !== '' && !pending && (error ?? '') === ''
}

export function useFilePages<T extends { id?: string }>({ path, counts, load }: FilePagesOptions<T>) {
  const { data: firstPage, reload, ...listing } = useDriveListing({
    path: firstPagePath(path, counts),
    load,
    fallbackError: 'Failed to load files',
  })
  const [request] = useState(createLatestDriveRequest)
  const [tail, setTail] = useState<{ first: FilePage<T>; page: FilePage<T>; pending?: boolean; error?: string }>()
  const current = tail?.first === firstPage ? tail : undefined
  const { page = firstPage, pending, error: moreError } = current ?? {}
  const cursor = page?.nextCursor ?? ''

  useLayoutEffect(() => {
    setTail(undefined)
    return request.cancel
  }, [path, firstPage, request])

  const loadMore = useCallback(() => {
    const start = firstPage
    if (!start || path === null || path === '' || !page || cursor === '' || pending) return
    const url = `${path}&cursor=${encodeURIComponent(cursor)}`
    setTail({ first: start, page, pending: true })
    void request.run({
      load: async signal => appendFilePage(page, await load(url, signal)),
      onSuccess: merged => setTail({ first: start, page: merged }),
      onError: error => {
        if (error instanceof Error && 'code' in error && error.code === 'INVALID_CURSOR') {
          setTail({ first: start, page, error: 'The listing changed. Refresh files to continue.' })
          void reload()
          return
        }
        setTail({ first: start, page, error: error instanceof Error ? error.message : 'Failed to load more files' })
      },
    })
  }, [firstPage, reload, path, page, cursor, pending, request, load])
  const sentinel = usePageSentinel(canObserveNextPage({ cursor, pending, error: moreError }), loadMore)

  return { ...listing, data: firstPage, reload, page, sentinel, loadMore, loadingMore: pending, moreError }
}
