import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { errorMessage } from '@/modules/storage/storage-feedback'
import {
  type CompressionJobStatus,
  type CompressionOverview,
  type CompressionTask,
  compressionListPath,
  mergeCompressionJobs,
} from './compression'

export type CompressionStatusFilter = CompressionJobStatus | ''
export type CompressionTaskFilter = CompressionTask | ''
type Query = { status: CompressionStatusFilter; task: CompressionTaskFilter; revision: number; page?: number }

type JobPage = Pick<CompressionOverview, 'jobs' | 'nextCursor' | 'total' | 'page'>
type PageResult = { page?: JobPage; revision: number; error: string }
type Results = Map<string, PageResult>

// WHY: Cursor and numbered reads for one status and task must not overwrite each other.
function resultKey({ status, task, page }: { status: CompressionStatusFilter; task: CompressionTaskFilter; page: number | undefined }) {
  return page === undefined ? `${status}:${task}` : `${status}:${task}:${page}`
}

// DESIGN: Each status has its own cursor. Policy, totals and workers belong to the whole overview.
function useCompressionResults(query: Query, failureMessage: string) {
  const { status, task, revision, page } = query
  const key = resultKey({ status, task, page })
  const [data, commitData] = useState<CompressionOverview | null>(null)
  const sequence = useRef(0)
  const setData = useCallback((next: React.SetStateAction<CompressionOverview | null>) => {
    sequence.current++
    commitData(next)
  }, [])
  const [results, setResults] = useState<Results>(() => new Map())
  const [requests] = useState(() => new Map<string, AbortController>())
  const current = results.get(key)
  const loading = current?.revision !== revision

  // WHY: Switching tabs must not abort a pending read. Refresh and mutations invalidate all pages.
  useEffect(() => () => {
    for (const controller of requests.values()) controller.abort()
    requests.clear()
  }, [requests, revision])

  useEffect(() => {
    if (!loading || requests.has(key)) return
    const controller = new AbortController()
    const attempt = ++sequence.current
    requests.set(key, controller)
    void apiFetch<CompressionOverview>(compressionListPath({ status, task, page }), {
      signal: controller.signal,
      cache: 'no-store',
    }).then(result => {
      if (controller.signal.aborted) return
      // WHY: An earlier tab can finish after a newer read or a saved policy.
      if (attempt === sequence.current) commitData(result)
      else commitData(previous => previous ?? result)
      const loadedPage = { jobs: result.jobs, nextCursor: result.nextCursor, total: result.total, page: result.page }
      setResults(previous => new Map(previous).set(key, { page: loadedPage, revision, error: '' }))
    }).catch(reason => {
      if (controller.signal.aborted) return
      const error = errorMessage(reason, failureMessage)
      setResults(previous => new Map(previous).set(key, { page: previous.get(key)?.page, revision, error }))
    }).finally(() => {
      if (requests.get(key) === controller) requests.delete(key)
    })
  }, [loading, requests, key, status, task, page, revision, failureMessage])

  function append(result: CompressionOverview) {
    setData(result)
    setResults(previous => {
      const jobs = mergeCompressionJobs(previous.get(key)?.page?.jobs ?? [], result.jobs)
      const appendedPage = { jobs, nextCursor: result.nextCursor }
      return new Map(previous).set(key, { page: appendedPage, revision, error: '' })
    })
  }
  const visible = data ? { ...data, ...(current?.page ?? { jobs: [], nextCursor: null }) } : null
  return { data: visible, setData, loading, error: loading ? '' : current.error, append }
}

export function useCompressionOverview({
  status = '',
  task = '',
  page,
  failureMessage,
}: {
  status?: CompressionStatusFilter
  task?: CompressionTaskFilter
  page?: number
  failureMessage: string
}) {
  const [revision, setRevision] = useState(0)
  const query = useMemo<Query>(() => ({ status, task, revision, page }), [status, task, revision, page])
  const { data, setData, loading, error, append } = useCompressionResults(query, failureMessage)
  const pagination = useCompressionPagination({ query, append })
  const reload = useCallback(() => setRevision((value) => value + 1), [])
  return {
    data,
    setData,
    loading,
    error,
    readBlocked: loading || Boolean(error),
    reload,
    revision,
    loadingMore: pagination.loadingMore,
    paginating: pagination.paginating,
    moreError: pagination.moreError,
    loadMore: () => void pagination.loadMore(loading ? null : (data?.nextCursor ?? null)),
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
        compressionListPath({ cursor, status: query.status, task: query.task }),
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
