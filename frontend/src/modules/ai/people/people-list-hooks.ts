import { useCallback, useEffect, useState, type RefObject } from 'react'
import { clampOffset, peopleApi, type Face, type FaceList, type FaceView, type PeopleList, type Person } from './api'
import type { Notice } from './people-types'

type PeopleListOptions = {
  allowed: boolean; hidden: boolean; query: string; offset: number; setOffset: (offset: number) => void
}

type PeoplePageSetters = {
  offset: number; setPeople: (people: Person[]) => void; setTotal: (total: number) => void
  setLoaded: (loaded: boolean) => void; setError: (error: boolean) => void; setLoading: (loading: boolean) => void
  setOffset: (offset: number) => void
}

function applyPeopleListPage(data: PeopleList, setters: PeoplePageSetters) {
  const { offset, setPeople, setTotal, setLoaded, setError, setLoading, setOffset } = setters
  setPeople(data.items)
  setTotal(data.total)
  setLoaded(true)
  setError(false)
  setLoading(false)
  if (data.total === 0) {
    if (offset !== 0) setOffset(0)
  } else if (offset >= data.total) {
    setOffset(clampOffset({ total: data.total, offset }))
  }
}

export function usePeopleList({ allowed, hidden, query, offset, setOffset }: PeopleListOptions) {
  const [people, setPeople] = useState<Person[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState(false)
  const [reload, setReload] = useState(0)
  const refresh = useCallback(() => setReload((value) => value + 1), [])

  useEffect(() => {
    if (!allowed) return
    const controller = new AbortController()
    const { signal } = controller
    setLoading(true)
    peopleApi.listPeople({ hidden, query, offset, signal }).then((data) => {
      if (signal.aborted) return
      applyPeopleListPage(data, { offset, setPeople, setTotal, setLoaded, setError, setLoading, setOffset })
    }).catch(() => {
      if (signal.aborted) return
      setPeople([])
      setError(true)
      setLoading(false)
    })
    return () => controller.abort()
  }, [allowed, hidden, query, offset, reload, setOffset])

  return { people, total, loading, loaded, error, refresh }
}

export type PeopleListState = ReturnType<typeof usePeopleList>

type FaceListOptions = {
  allowed: boolean
  faceView: FaceView | null
  personId: string | null
  offset: number
  setOffset: (offset: number) => void
  revisionRef: RefObject<number | null>
  setDetailPerson: (person: Person | null) => void
  setNotice: (notice: Notice) => void
}

type FacePageSetters = {
  offset: number; setFaces: (faces: Face[]) => void; setTotal: (total: number) => void
  setError: (error: boolean) => void; setLoading: (loading: boolean) => void; setOffset: (offset: number) => void
}

function applyFaceListPage(data: FaceList, setters: FacePageSetters) {
  const { offset, setFaces, setTotal, setError, setLoading, setOffset } = setters
  setFaces(data.items)
  setTotal(data.total)
  setError(false)
  setLoading(false)
  if (data.total === 0) {
    if (offset !== 0) setOffset(0)
  } else if (offset >= data.total) {
    setOffset(clampOffset({ total: data.total, offset }))
  }
}

function useFaceTabPages(allowed: boolean, reload: number) {
  const [pages] = useState(() => new Map<FaceView, FaceList>())
  useEffect(() => { pages.clear() }, [pages, allowed, reload])
  return pages
}

export function useFaceList({ allowed, faceView, personId, offset, setOffset, revisionRef, setDetailPerson, setNotice }: FaceListOptions) {
  const [faces, setFaces] = useState<Face[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const [reload, setReload] = useState(0)
  const refresh = useCallback(() => setReload((value) => value + 1), [])
  const clear = useCallback(() => { setFaces([]); setTotal(0) }, [])
  const clearLoaded = useCallback(() => setFaces([]), [])
  const pages = useFaceTabPages(allowed, reload)

  useEffect(() => {
    if (faceView === null || !allowed) return
    const setters = { offset, setFaces, setTotal, setError, setLoading, setOffset }
    const cached = pages.get(faceView)
    if (offset === 0 && cached && cached.revision === revisionRef.current) {
      applyFaceListPage(cached, setters)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    setLoading(true)
    peopleApi.listFaces({ view: faceView, personId, offset, signal }).then((data) => {
      if (signal.aborted) return
      if (revisionRef.current !== data.revision) pages.clear()
      if (faceView !== 'person' && offset === 0) pages.set(faceView, data)
      revisionRef.current = data.revision
      if (faceView === 'person') {
        if (data.person === null) {
          setNotice({ text: 'This person is no longer available.', error: true })
          setDetailPerson(null)
          setFaces([])
          setTotal(0)
          setLoading(false)
          return
        }
        setDetailPerson(data.person)
      }
      applyFaceListPage(data, setters)
    }).catch(() => {
      if (signal.aborted) return
      setFaces([])
      setError(true)
      setLoading(false)
    })
    return () => controller.abort()
  }, [allowed, faceView, personId, offset, reload, pages, revisionRef, setDetailPerson, setNotice, setOffset])

  return { faces, total, loading, error, refresh, clear, clearLoaded }
}

export type FaceListState = ReturnType<typeof useFaceList>
