import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createLatestDriveRequest } from '@/lib/drive-listing'
import { appendFilePage, type FilePage } from '@/lib/file-pages'
import { useDriveListing } from '@/lib/use-drive-listing'

export function useFilePages<T extends { id?: string }>(path: string | null, counts: boolean,
  load: (url: string, signal: AbortSignal) => Promise<FilePage<T>>) {
  const first = useDriveListing(path && counts ? `${path}&folderCounts=1` : path, load, 'Failed to load files')
  const [request] = useState(createLatestDriveRequest)
  const [tail, setTail] = useState<{ first: FilePage<T>; page: FilePage<T>; pending?: boolean; error?: string }>()
  const current = tail?.first === first.data ? tail : undefined
  const page = current?.page ?? first.data
  const sentinel = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    setTail(undefined)
    return request.cancel
  }, [path, first.data, request])

  const loadMore = useCallback(() => {
    const start = first.data
    if (!start || !path || !page?.nextCursor || current?.pending) return
    const url = `${path}&cursor=${encodeURIComponent(page.nextCursor)}`
    setTail({ first: start, page, pending: true })
    void request.run(async signal => appendFilePage(page, await load(url, signal)),
      merged => setTail({ first: start, page: merged }),
      error => {
        // The anchor may have been moved, unstarred or trashed in another tab.
        if (error instanceof Error && 'code' in error && error.code === 'INVALID_CURSOR') {
          setTail({ first: start, page, error: 'The listing changed. Refresh files to continue.' })
          void first.reload()
          return
        }
        setTail({ first: start, page, error: error instanceof Error ? error.message : 'Failed to load more files' })
      })
  }, [first.data, first.reload, path, page, current?.pending, request, load])

  useEffect(() => {
    const node = sentinel.current
    if (!node || !page?.nextCursor || current?.pending || current?.error || !('IntersectionObserver' in window)) return
    let active = true
    const observer = new IntersectionObserver(([entry]) => {
      if (active && entry.isIntersecting) loadMore()
    }, { rootMargin: '800px' })
    observer.observe(node)
    return () => { active = false; observer.disconnect() }
  }, [page, current, loadMore])

  return { ...first, page, sentinel, loadMore, loadingMore: current?.pending, moreError: current?.error }
}
