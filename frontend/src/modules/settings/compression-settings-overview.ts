import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { errorMessage } from '@/modules/storage/storage-feedback'
import {
  type CompressionJobStatus,
  type CompressionOverview,
  compressionListPath,
  mergeCompressionJobs,
} from './compression'

export type CompressionStatusFilter = CompressionJobStatus | ''
type Query = { status: CompressionStatusFilter; revision: number }

type JobPage = Pick<CompressionOverview, 'jobs' | 'nextCursor'>
type PageResult = { page?: JobPage; revision: number; error: string }
type Results = Map<CompressionStatusFilter, PageResult>

// DESIGN: Each status has its own cursor. Policy, totals and workers belong to the whole overview.
function useCompressionResults(query: Query, failureMessage: string) {
  const { status, revision } = query
  const [data, commitData] = useState<CompressionOverview | null>(null)
  const sequence = useRef(0)
  const setData = useCallback((next: React.SetStateAction<CompressionOverview | null>) => {
    sequence.current++
    commitData(next)
  }, [])
  const [results, setResults] = useState<Results>(() => new Map())
  const [requests] = useState(() => new Map<CompressionStatusFilter, AbortController>())
  const current = results.get(status)
  const loading = current?.revision !== revision

  // WHY: Switching tabs must not abort a pending read. Refresh and mutations invalidate all pages.
  useEffect(() => () => {
    for (const controller of requests.values()) controller.abort()
    requests.clear()
  }, [requests, revision])

  useEffect(() => {
    if (!loading || requests.has(status)) return
    const controller = new AbortController()
    const attempt = ++sequence.current
    requests.set(status, controller)
    void apiFetch<CompressionOverview>(compressionListPath({ status }), {
      signal: controller.signal,
      cache: 'no-store',
    }).then(result => {
      if (controller.signal.aborted) return
      // WHY: An earlier tab can finish after a newer read or a saved policy.
      if (attempt === sequence.current) commitData(result)
      else commitData(previous => previous ?? result)
      const page = { jobs: result.jobs, nextCursor: result.nextCursor }
      setResults(previous => new Map(previous).set(status, { page, revision, error: '' }))
    }).catch(reason => {
      if (controller.signal.aborted) return
      const error = errorMessage(reason, failureMessage)
      setResults(previous => new Map(previous).set(status, { page: previous.get(status)?.page, revision, error }))
    }).finally(() => {
      if (requests.get(status) === controller) requests.delete(status)
    })
  }, [loading, requests, status, revision, failureMessage])

  function append(result: CompressionOverview) {
    setData(result)
    setResults(previous => {
      const jobs = mergeCompressionJobs(previous.get(status)?.page?.jobs ?? [], result.jobs)
      const page = { jobs, nextCursor: result.nextCursor }
      return new Map(previous).set(status, { page, revision, error: '' })
    })
  }
  const visible = data ? { ...data, ...(current?.page ?? { jobs: [], nextCursor: null }) } : null
  return { data: visible, setData, loading, error: loading ? '' : current.error, append }
}

export function useCompressionOverview({
  status = '',
  failureMessage,
}: {
  status?: CompressionStatusFilter
  failureMessage: string
}) {
  const [revision, setRevision] = useState(0)
  const query = useMemo<Query>(() => ({ status, revision }), [status, revision])
  const { data, setData, loading, error, append } = useCompressionResults(query, failureMessage)
  const page = useCompressionPagination({ query, append })
  const reload = useCallback(() => setRevision((value) => value + 1), [])
  return {
    data,
    setData,
    loading,
    error,
    readBlocked: loading || Boolean(error),
    reload,
    revision,
    loadingMore: page.loadingMore,
    paginating: page.paginating,
    moreError: page.moreError,
    loadMore: () => void page.loadMore(loading ? null : (data?.nextCursor ?? null)),
  }
}

function useCompressionPagination({
  query,
  append,
}: {
  query: Query
  append: (result: CompressionOverview) => void
}) {
  const request = useRef<AbortController | null>(null)
  const [page, setPage] = useState<{ query: Query; loading: boolean; error: string } | null>(null)
  const current = page?.query === query ? page : null
  useEffect(() => () => request.current?.abort(), [query])

  async function loadMore(cursor: string | null) {
    if (cursor === null || cursor === '' || current?.loading) return
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setPage({ query, loading: true, error: '' })
    try {
      const result = await apiFetch<CompressionOverview>(
        compressionListPath({ cursor, status: query.status }),
        {
          signal: controller.signal,
          cache: 'no-store',
        },
      )
      if (controller.signal.aborted) return
      append(result)
      setPage({ query, loading: false, error: '' })
    } catch (reason) {
      if (controller.signal.aborted) return
      setPage({
        query,
        loading: false,
        error: errorMessage(reason, 'Could not load more compression jobs.'),
      })
    }
  }
  return { loadMore, paginating: current !== null, loadingMore: Boolean(current?.loading), moreError: current?.error ?? '' }
}
