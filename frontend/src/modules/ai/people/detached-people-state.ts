import { useEffect, useState } from 'react'
import { PEOPLE_PAGE_SIZE, isStaleError, peopleApi, type DetachedIdentity, type DetachedIdentityPage } from './api'

const SEARCH_DELAY_MS = 180

type SearchRequest = { query: string; offset: number; revision?: number }
type SearchResult = { request: SearchRequest; page: DetachedIdentityPage | null; stale: boolean }

export function useDetachedPeople() {
  const [request, setRequest] = useState<SearchRequest>({ query: '', offset: 0 })
  const [result, setResult] = useState<SearchResult | null>(null)
  const current = result?.request === request ? result : null
  const page = current?.page ?? null
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const timer = window.setTimeout(() => {
      void peopleApi.searchDetached({ ...request, limit: PEOPLE_PAGE_SIZE, signal }).then(
        data => { if (!signal.aborted) setResult({ request, page: data, stale: false }) },
        (error: unknown) => { if (!signal.aborted) setResult({ request, page: null, stale: isStaleError(error) }) },
      )
    }, request.query.trim() === '' ? 0 : SEARCH_DELAY_MS)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [request])
  const setQuery = (query: string) => setRequest({ query, offset: 0 })
  const reload = () => setQuery(request.query)
  const goTo = (offset: number) => setRequest({ query: request.query, offset, revision: page?.revision })
  return { query: request.query, offset: request.offset, page, loading: current === null, stale: current?.stale === true, setQuery, reload, goTo }
}

export function detachedLabel(identity: DetachedIdentity): string {
  const name = identity.name?.trim()
  return name === undefined || name === '' ? 'Unnamed person' : name
}
