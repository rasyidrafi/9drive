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

export function useCompressionOverview({
  status = '',
  failureMessage,
}: {
  status?: CompressionStatusFilter
  failureMessage: string
}) {
  const [revision, setRevision] = useState(0)
  const query = useMemo<Query>(() => ({ status, revision }), [status, revision])
  const [data, setData] = useState<CompressionOverview | null>(null)
  const [settled, setSettled] = useState<{ query: Query; error: string } | null>(null)
  const [dataStatus, setDataStatus] = useState(status)
  const page = useCompressionPagination({ query, setData })
  const reload = useCallback(() => setRevision((value) => value + 1), [])

  useEffect(() => {
    const controller = new AbortController()
    void apiFetch<CompressionOverview>(compressionListPath({ status }), {
      signal: controller.signal,
      cache: 'no-store',
    })
      .then((result) => {
        if (controller.signal.aborted) return
        setData(result)
        setDataStatus(status)
        setSettled({ query, error: '' })
      })
      .catch((reason) => {
        if (controller.signal.aborted) return
        setSettled({ query, error: errorMessage(reason, failureMessage) })
      })
    return () => controller.abort()
  }, [status, query, failureMessage])

  const loading = settled?.query !== query
  const error = loading ? '' : settled.error
  const visible = data && dataStatus !== status ? { ...data, jobs: [], nextCursor: null } : data
  return {
    data: visible,
    setData,
    loading,
    error,
    readBlocked: loading || Boolean(error),
    reload,
    revision,
    loadingMore: page.loadingMore,
    paginating: page.paginating,
    moreError: page.moreError,
    loadMore: () => void page.loadMore(loading ? null : (visible?.nextCursor ?? null)),
  }
}

function useCompressionPagination({
  query,
  setData,
}: {
  query: Query
  setData: React.Dispatch<React.SetStateAction<CompressionOverview | null>>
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
      setData((previous) =>
        previous ? { ...result, jobs: mergeCompressionJobs(previous.jobs, result.jobs) } : result,
      )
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
