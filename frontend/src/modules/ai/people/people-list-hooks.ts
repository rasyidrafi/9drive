import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { clearPeopleThumbnails } from '@/lib/thumbnail-cache'
import { clampOffset, isPeopleAccessDenied, isStaleError, peopleApi, type FaceList, type FaceView, type PeopleList, type PeopleMode } from './api'

type PeopleQuery = { kind: 'people'; mode: PeopleMode; profileId?: string; hidden: boolean; query: string }
type FacesQuery = { kind: 'faces'; view: FaceView | null; profileId?: string; personId: string | null }
type PageRequest<Q> = { active: boolean; query: Q; onWithdrawal: () => void }
type PageRead = { signal: AbortSignal; revision?: number; offset: number }
type PageResult<T> = { key: string; scopeKey: string; data: T | null; stale: boolean }
type PageState<T> = ReturnType<typeof pagePresentation<T>> & { offset: number; setOffset: (offset: number) => void; refresh: () => void }

function readPeoplePage({ mode, profileId, hidden, query }: PeopleQuery, options: PageRead): Promise<PeopleList> {
  return peopleApi.listPeople({ mode, profileId, hidden, query, ...options })
}

function readFacePage({ view, profileId, personId }: FacesQuery, options: PageRead): Promise<FaceList> {
  if (view === null) throw new Error('A view is required to list faces')
  return peopleApi.listFaces({ view, profileId, personId, ...options })
}

function pagePresentation<T>(result: PageResult<T> | null, { active, requestKey, scopeKey }: {
  active: boolean; requestKey: string; scopeKey: string
}) {
  if (!active || result === null) {
    return { data: null, loading: active, previous: null, error: false, stale: false }
  }
  const matches = result.key === requestKey
  return {
    data: matches ? result.data : null, loading: !matches,
    previous: result.scopeKey === scopeKey ? result.data : null,
    error: matches && result.data === null, stale: matches && result.stale,
  }
}

function useCollectionPage<Query, Data extends PeopleList | FaceList>(
  { active, query, onWithdrawal }: PageRequest<Query>,
  readPage: (query: Query, options: PageRead) => Promise<Data>,
): PageState<Data> {
  const [generation, setGeneration] = useState(0)
  const [result, setResult] = useState<PageResult<Data> | null>(null)
  const scopeKey = JSON.stringify([query, generation])
  const [paging, setPaging] = useState({ scopeKey, offset: 0 })
  if (paging.scopeKey !== scopeKey) setPaging({ scopeKey, offset: 0 })
  const offset = paging.scopeKey === scopeKey ? paging.offset : 0
  const requestKey = JSON.stringify([scopeKey, offset])
  const setOffset = useCallback((offset: number) => setPaging({ scopeKey, offset }), [scopeKey])
  const anchor = useRef<{ scope: string; revision: number } | null>(null)
  const refresh = useCallback(() => setGeneration(value => value + 1), [])

  useEffect(() => {
    if (!active) {
      anchor.current = null
      setResult(null)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    const revision = offset > 0 && anchor.current?.scope === scopeKey ? anchor.current.revision : undefined
    readPage(query, { signal, revision, offset }).then(data => {
      if (signal.aborted) return
      anchor.current = { scope: scopeKey, revision: data.revision }
      const nextOffset = clampOffset({ offset, total: data.total })
      if (nextOffset !== offset) setPaging({ scopeKey, offset: nextOffset })
      setResult({ key: requestKey, scopeKey, data, stale: false })
    }).catch((error: unknown) => {
      if (signal.aborted) return
      const stale = isStaleError(error)
      const unavailable = isPeopleAccessDenied(error)
      if (stale || unavailable) clearPeopleThumbnails()
      if (unavailable) onWithdrawal()
      setResult({ key: requestKey, scopeKey, data: null, stale })
    })
    return () => controller.abort()
  }, [active, scopeKey, requestKey, offset, onWithdrawal, query, readPage])

  return { ...pagePresentation(result, { active, requestKey, scopeKey }), offset, setOffset, refresh }
}

type CommonOptions = { allowed: boolean; profileId?: string; onWithdrawal: () => void }

export function usePeopleList({ allowed, mode, profileId, hidden, query, onWithdrawal }: CommonOptions & {
  mode: PeopleMode; hidden: boolean; query: string
}) {
  const request = useMemo<PeopleQuery>(() => ({ kind: 'people', mode, profileId, hidden, query }), [mode, profileId, hidden, query])
  const page = useCollectionPage({ active: allowed, query: request, onWithdrawal }, readPeoplePage)
  return { ...page, people: page.data?.items ?? [], total: page.data?.total ?? 0, loaded: page.data !== null }
}

export function useFaceList({ allowed, faceView, personId, profileId, onWithdrawal }: CommonOptions & {
  faceView: FaceView | null; personId: string | null
}) {
  const request = useMemo<FacesQuery>(() => ({ kind: 'faces', view: faceView, personId, profileId }), [faceView, personId, profileId])
  const page = useCollectionPage({ active: allowed && faceView !== null, query: request, onWithdrawal }, readFacePage)
  return { ...page, faces: page.data?.items ?? [], total: page.data?.total ?? 0 }
}
