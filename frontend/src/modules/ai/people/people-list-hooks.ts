import { useCallback, useEffect, useMemo, useState } from 'react'
import { clearPeopleThumbnails } from '@/lib/thumbnail-cache'
import { onThumbnailPresentationSaved, type ThumbnailPresentation } from '@/lib/thumbnail-presentation'
import { clampOffset, isPeopleAccessDenied, isStaleError, peopleApi, type FaceList, type FaceView, type PeopleList, type PeopleMode } from './api'

type PeopleQuery = { kind: 'people'; mode: PeopleMode; profileId?: string; hidden: boolean; query: string }
type FacesQuery = { kind: 'faces'; view: FaceView | null; profileId?: string; personId: string | null; frames: boolean }
type PageRequest<Q> = { active: boolean; retain?: boolean; query: Q; onWithdrawal: () => void }
type PageRead = { signal: AbortSignal; revision?: number; offset: number }
type PageResult<T> = { key: string; scopeKey: string; generation: number; data: T | null; previous: T | null; stale: boolean }
type PageState<T> = ReturnType<typeof pagePresentation<T>> & {
  offset: number; setOffset: (offset: number) => void; adoptPage: (offset: number, data: T) => void
  refresh: () => void; updatePage: (update: (data: T) => T) => void
}

function readPeoplePage({ mode, profileId, hidden, query }: PeopleQuery, options: PageRead): Promise<PeopleList> {
  return peopleApi.listPeople({ mode, profileId, hidden, query, ...options })
}

function readFacePage({ view, profileId, personId, frames }: FacesQuery, options: PageRead): Promise<FaceList> {
  if (view === null) throw new Error('A view is required to list faces')
  return peopleApi.listFaces({ view, profileId, personId, frames, ...options })
}

function pagePresentation<T>(result: PageResult<T> | null, { active, requestKey, scopeKey, generation }: {
  active: boolean; requestKey: string; scopeKey: string; generation: number
}) {
  if (!active || result === null) {
    return { data: null, loading: active, previous: null, verified: null, error: false, stale: false }
  }
  const matches = result.key === requestKey
  const sameScope = result.scopeKey === scopeKey
  return {
    data: matches ? result.data : null, loading: !matches,
    previous: sameScope ? result.data ?? result.previous : null,
    verified: sameScope && result.generation === generation ? result.data : null,
    error: matches && result.data === null, stale: matches && result.stale,
  }
}

function useCollectionPage<Query, Data extends PeopleList | FaceList>(
  { active, retain = false, query, onWithdrawal }: PageRequest<Query>,
  readPage: (query: Query, options: PageRead) => Promise<Data>,
): PageState<Data> {
  const [generation, setGeneration] = useState(0)
  const [result, setResult] = useState<PageResult<Data> | null>(null)
  const scopeKey = JSON.stringify(query)
  const [paging, setPaging] = useState({ scopeKey, offset: 0 })
  if (paging.scopeKey !== scopeKey) setPaging({ scopeKey, offset: 0 })
  const offset = paging.scopeKey === scopeKey ? paging.offset : 0
  const requestKey = JSON.stringify([scopeKey, offset, generation])
  const setOffset = useCallback((offset: number) => setPaging({ scopeKey, offset }), [scopeKey])
  const adoptPage = useCallback((offset: number, data: Data) => {
    setPaging({ scopeKey, offset })
    setResult({ key: JSON.stringify([scopeKey, offset, generation]), scopeKey, generation, data, previous: data, stale: false })
  }, [scopeKey, generation])
  const refresh = useCallback(() => setGeneration(value => value + 1), [])
  const updatePage = useCallback((update: (data: Data) => Data) => {
    setResult(current => {
      if (current === null || current.scopeKey !== scopeKey) return current
      const data = current.data === null ? null : update(current.data)
      const previous = current.previous === current.data ? data : current.previous === null ? null : update(current.previous)
      return data === current.data && previous === current.previous ? current : { ...current, data, previous }
    })
  }, [scopeKey])

  useEffect(() => {
    if (!active) {
      if (!retain) setResult(null)
      return
    }
    if (result?.key === requestKey) return
    const controller = new AbortController()
    const { signal } = controller
    readPage(query, { signal, offset }).then(data => {
      if (signal.aborted) return
      const nextOffset = clampOffset({ offset, total: data.total })
      if (nextOffset !== offset) setPaging({ scopeKey, offset: nextOffset })
      setResult({ key: requestKey, scopeKey, generation, data, previous: data, stale: false })
    }).catch((error: unknown) => {
      if (signal.aborted) return
      const stale = isStaleError(error)
      const unavailable = isPeopleAccessDenied(error)
      if (stale || unavailable) clearPeopleThumbnails()
      if (unavailable) onWithdrawal()
      setResult(previous => ({ key: requestKey, scopeKey, generation, data: null,
        previous: previous?.scopeKey === scopeKey ? previous.data ?? previous.previous : null, stale }))
    })
    return () => controller.abort()
  }, [active, retain, scopeKey, requestKey, generation, offset, onWithdrawal, query, readPage, result?.key])

  return { ...pagePresentation(result, { active, requestKey, scopeKey, generation }), offset, setOffset, adoptPage, refresh, updatePage }
}

type CommonOptions = { allowed: boolean; profileId?: string; onWithdrawal: () => void }

export function usePeopleList({ allowed, retain, mode, profileId, hidden, query, onWithdrawal }: CommonOptions & {
  mode: PeopleMode; hidden: boolean; query: string; retain?: boolean
}) {
  const request = useMemo<PeopleQuery>(() => ({ kind: 'people', mode, profileId, hidden, query }), [mode, profileId, hidden, query])
  const page = useCollectionPage({ active: allowed, retain, query: request, onWithdrawal }, readPeoplePage)
  return { ...page, people: page.data?.items ?? [], total: page.data?.total ?? 0, loaded: page.data !== null }
}

type FaceListOptions = CommonOptions & { faceView: FaceView | null; personId: string | null; frames?: boolean }

function useAlbumTabVisits(scope: string, frames: boolean) {
  const initial = { scope, firstFrames: frames, both: false }
  const [stored, setStored] = useState(initial)
  const visits = stored.scope === scope ? stored : initial
  const both = visits.both || visits.firstFrames !== frames
  if (stored.scope !== scope || stored.both !== both) {
    setStored({ ...visits, both })
  }
  return { media: both || !frames, frames: both || frames }
}

function updateAlbumThumbnail(data: FaceList, { id, value }: { id: string; value: ThumbnailPresentation }): FaceList {
  const { x: thumbnailPositionX, y: thumbnailPositionY, thumbnailVersion } = value
  const file = data.files?.find(item => item.id === id)
  if (file === undefined || thumbnailVersion === null ||
    (file.thumbnailVersion === thumbnailVersion && file.thumbnailPositionX === thumbnailPositionX && file.thumbnailPositionY === thumbnailPositionY)) return data
  return { ...data, files: data.files?.map(item => item === file
    ? { ...item, thumbnailVersion, thumbnailPositionX, thumbnailPositionY }
    : item) }
}

function useFacePages({ allowed, faceView, personId, profileId, onWithdrawal, frames, album }: FaceListOptions & { album: boolean; frames: boolean }) {
  const active = allowed && faceView !== null
  const visits = useAlbumTabVisits(JSON.stringify([active, faceView, personId, profileId]), frames)
  const request = useMemo<FacesQuery>(() => ({ kind: 'faces', view: faceView, personId, profileId, frames: false }), [faceView, personId, profileId])
  const frameRequest = useMemo<FacesQuery>(() => ({ kind: 'faces', view: faceView, personId, profileId, frames: true }), [faceView, personId, profileId])
  const mediaPage = useCollectionPage({ active: active && (!album || visits.media), query: request, onWithdrawal }, readFacePage)
  const framePage = useCollectionPage({ active: active && album && visits.frames, query: frameRequest, onWithdrawal }, readFacePage)
  const { refresh: refreshMedia, updatePage: updateMedia } = mediaPage
  const { refresh: refreshFrames, updatePage: updateFrames } = framePage
  useEffect(() => {
    if (!active || !album) return
    // WHY: Cached album pages may predate even the settings loaded by the editor.
    return onThumbnailPresentationSaved((id, value) => {
      const update = (data: FaceList) => updateAlbumThumbnail(data, { id, value })
      updateMedia(update)
      updateFrames(update)
    })
  }, [active, album, updateMedia, updateFrames])
  const refresh = useCallback(() => { refreshMedia(); refreshFrames() }, [refreshMedia, refreshFrames])
  return { mediaPage, framePage, refresh }
}

export function useFaceList(options: FaceListOptions) {
  const album = options.faceView === 'identity' || options.faceView === 'person'
  const frames = album && options.frames === true
  const { mediaPage, framePage, refresh } = useFacePages({ ...options, frames, album })
  const page = frames ? framePage : mediaPage
  const otherPage = frames ? mediaPage : framePage
  return { ...page, refresh, ...albumMetadata(page, otherPage), faces: page.data?.items ?? [], total: page.data?.total ?? 0 }
}

function albumMetadata(page: PageState<FaceList>, otherPage: PageState<FaceList>) {
  // WHY: Retained metadata keeps the heading stable, but a cleared crop lease needs a freshly verified album.
  const verifiedAlbum = page.verified ?? otherPage.verified
  return {
    albumInfo: verifiedAlbum ?? page.previous ?? otherPage.previous,
    albumCover: { faceId: verifiedAlbum?.person?.coverId ?? null, loading: page.loading && verifiedAlbum === null },
  }
}
