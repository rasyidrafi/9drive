import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useSearchParams } from 'react-router'
import { useSelectAll, useSelectionRange } from '@/lib/collection-selection'
import { useLayoutCount } from '@/components/ui/layout-counts'
import { discardPeopleThumbnails, peopleInvalidatedEvent } from '@/lib/thumbnail-session'
import { clearPeopleThumbnails } from '@/lib/thumbnail-cache'
import { getPeopleAccess, type PeopleAccess } from './access'
import { groupFacesByFile, isPeopleAccessDenied, isPeopleUnavailable, peopleApi, pruneFaceSelection, selectedFaces, toggleFaceSelection, uniqueFileIds, type Action, type Face, type FaceView, type PeopleMode, type PeopleProfile, type Person, type Status } from './api'
import { useFaceList, usePeopleList } from './people-list-hooks'
import type { MainView, Notice } from './people-types'

const DEFAULT_PLACEHOLDER_COUNT = 5

export function usePeopleStatus() {
  const [status, setStatus] = useState<Status | null>(null)
  const [access, setAccess] = useState<PeopleAccess | null>(null)
  const [accessError, setAccessError] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [unavailable, setUnavailable] = useState(false)
  const [reload, setReload] = useState(0)
  const [accessReload, setAccessReload] = useState(0)
  const pending = useRef<AbortController | null>(null)
  const pendingAccess = useRef<AbortController | null>(null)
  const refreshHealth = useCallback(() => { setLoading(true); setReload(value => value + 1) }, [])
  const refresh = useCallback(() => { setAccess(null); setAccessError(false); setAccessReload(value => value + 1); refreshHealth() }, [refreshHealth])
  const retry = useCallback(() => { setUnavailable(false); refresh() }, [refresh])
  const withdraw = useCallback(() => {
    pending.current?.abort()
    pendingAccess.current?.abort()
    clearPeopleThumbnails()
    setUnavailable(true)
    setAccess(null)
    setStatus(null)
    setLoading(false)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    pending.current = controller
    setLoading(true)
    peopleApi.getStatus({ signal: controller.signal }).then((data) => {
      if (controller.signal.aborted) return
      if (!data.enabled || !data.indexing) {
        pendingAccess.current?.abort()
        clearPeopleThumbnails()
        setAccess({ enabled: data.enabled, indexing: data.indexing })
        setUnavailable(false)
      }
      setStatus(data)
      setError(false)
    }).catch((failure: unknown) => {
      if (controller.signal.aborted) return
      if (isPeopleAccessDenied(failure)) {
        withdraw()
      } else {
        setError(true)
      }
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [reload, withdraw])

  useEffect(() => {
    const controller = new AbortController()
    pendingAccess.current = controller
    getPeopleAccess(controller.signal).then(data => {
      if (controller.signal.aborted) return
      if (!data.enabled || !data.indexing) clearPeopleThumbnails()
      setAccess(data)
      setAccessError(false)
      setUnavailable(false)
    }).catch((failure: unknown) => {
      if (controller.signal.aborted) return
      if (isPeopleUnavailable(failure)) withdraw()
      else { clearPeopleThumbnails(); setAccess(null); setAccessError(true) }
    })
    return () => controller.abort()
  }, [accessReload, withdraw])

  return { status, access, accessError, loading, error, unavailable, refresh, refreshHealth, retry, withdraw }
}

export type PeopleStatusState = ReturnType<typeof usePeopleStatus>

function idParam(params: URLSearchParams, key: string) {
  const value = params.get(key)
  return value === '' ? null : value
}

function readPeopleNavigation(params: URLSearchParams) {
  const tab = params.get('view')
  const view: MainView = tab === 'review' || tab === 'unassigned' || tab === 'ignored' ? tab : 'people'
  const hidden = params.get('hidden') === '1'
  const profileId = idParam(params, 'profileId') ?? undefined
  const mode: PeopleMode = params.get('mode') === 'byProfile' && profileId !== undefined ? 'byProfile' : 'unified'
  const identityId = idParam(params, 'identityId')
  const detailPersonId = identityId ?? idParam(params, 'clusterId')
  const frameMode = detailPersonId !== null && params.get('frames') === '1'
  return { view, hidden, profileId, mode, identityId, detailPersonId, frameMode }
}

export function usePeopleNavigation() {
  const [params, setParams] = useSearchParams()
  const navigation = readPeopleNavigation(params)
  const [query, setQuery] = useState('')
  const deferredQuery = useDeferredValue(query)
  const [notice, setNotice] = useState<Notice>(null)
  const detailHeadingRef = useRef<HTMLHeadingElement>(null)
  const updateUrl = useCallback((changes: Record<string, string | undefined>, replace = false) => {
    const next = new URLSearchParams(params)
    for (const [key, value] of Object.entries(changes)) {
      if (value === undefined) next.delete(key)
      else next.set(key, value)
    }
    setParams(next, { replace })
  }, [params, setParams])
  useEffect(() => {
    if (navigation.detailPersonId === null && params.has('frames')) updateUrl({ frames: undefined }, true)
  }, [navigation.detailPersonId, params, updateUrl])
  const setView = (next: MainView) => updateUrl({ view: next === 'people' ? undefined : next, identityId: undefined, clusterId: undefined, frames: undefined })
  const setScope = (next: { mode: PeopleMode; profileId?: string }) => updateUrl({ profileId: next.profileId, mode: next.mode === 'unified' ? undefined : next.mode, identityId: undefined, clusterId: undefined, frames: undefined })
  const openPerson = (person: Person) => updateUrl({ identityId: person.kind === 'identity' ? person.id : undefined, clusterId: person.kind === 'cluster' ? person.id : undefined, frames: undefined })
  const closePerson = (replace = false) => updateUrl({ identityId: undefined, clusterId: undefined, frames: undefined }, replace)
  const setFrameMode = (value: boolean) => updateUrl({ frames: value && navigation.detailPersonId !== null ? '1' : undefined })
  const clearQuery = useCallback(() => setQuery(''), [])
  const toggleHidden = () => updateUrl({ hidden: navigation.hidden ? undefined : '1' })
  return { ...navigation, setView, query, deferredQuery, setScope,
    openPerson, closePerson, setFrameMode, notice, setNotice, detailHeadingRef, updateQuery: setQuery, clearQuery, toggleHidden }
}

export type PeopleNavigationState = ReturnType<typeof usePeopleNavigation>

export function useFaceSelection(faces: Face[], { grouped, active, scope = '' }: { grouped: boolean; active: boolean; scope?: string }) {
  const [storedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [selectionScope, setSelectionScope] = useState(scope)
  const selectedIds = useMemo(() => selectionScope === scope ? pruneFaceSelection(storedIds, faces) : new Set<string>(), [storedIds, faces, scope, selectionScope])
  if (selectionScope !== scope) setSelectionScope(scope)
  if (selectionScope !== scope || selectedIds.size !== storedIds.size) setSelectedIds(selectedIds)
  useSelectAll(active && faces.length > 0, () => setSelectedIds(new Set(faces.map(face => face.id))))
  const rangeFor = useSelectionRange(selectedIds, () => {
    const ordered = grouped ? groupFacesByFile(faces).flatMap(group => group.faces) : faces
    return ordered.map(face => face.id)
  })
  function toggleFace(id: string, shift = false) {
    const range = rangeFor(id, shift)
    setSelectedIds(current => range ? new Set([...current, ...range]) : toggleFaceSelection(current, id))
  }
  const clearSelection = useCallback(() => setSelectedIds(new Set<string>()), [])
  return { selectedIds, setSelectedIds, toggleFace, clearSelection }
}

export type FaceSelectionState = ReturnType<typeof useFaceSelection>

export function useFaceDerived(faces: Face[], selectedIds: ReadonlySet<string>) {
  const fileGroups = useMemo(() => groupFacesByFile(faces), [faces])
  const viewerFileIds = useMemo(() => uniqueFileIds(faces), [faces])
  const chosenFaces = useMemo(() => selectedFaces(faces, selectedIds), [faces, selectedIds])
  return { fileGroups, viewerFileIds, chosenFaces }
}

export type FaceDerivedState = ReturnType<typeof useFaceDerived>

function restorePhotoFocus(opener: string, frame = false) {
  window.requestAnimationFrame(() => {
    const selector = typeof CSS !== 'undefined' && 'escape' in CSS ? CSS.escape(opener) : opener
    document.querySelector<HTMLElement>(`[data-${frame ? 'frame' : 'photo'}="${selector}"]`)?.focus({ preventScroll: true })
  })
}

function scopedFrame(openedFrame: { scope: string; face: Face } | null, scope: string) {
  return openedFrame?.scope === scope ? openedFrame.face : null
}

export function usePhotoViewer(fileIds: readonly string[], { keepOpen = false, scope = '' }: { keepOpen?: boolean; scope?: string } = {}) {
  const [stored, setStored] = useState<{ scope: string; fileId: string | null }>({ scope, fileId: null })
  if (stored.scope !== scope) setStored({ scope, fileId: null })
  const viewerFileId = stored.scope === scope ? stored.fileId : null
  const setViewerFileId = useCallback((fileId: string | null) => setStored({ scope, fileId }), [scope])
  const openerRef = useRef<{ id: string; frame: boolean } | null>(null)
  const [openedFrame, setOpenedFrame] = useState<{ scope: string; face: Face } | null>(null)
  if (!keepOpen && viewerFileId !== null && !fileIds.includes(viewerFileId)) setViewerFileId(null)
  const clearViewer = useCallback(() => { setOpenedFrame(null); setViewerFileId(null) }, [setViewerFileId])
  const openPhoto = useCallback((fileId: string) => { openerRef.current = { id: fileId, frame: false }; setOpenedFrame(null); setViewerFileId(fileId) }, [setViewerFileId])
  const openFrame = useCallback((face: Face) => { openerRef.current = { id: face.id, frame: true }; setOpenedFrame({ scope, face }); setViewerFileId(face.fileId) }, [scope, setViewerFileId])
  const closePhoto = useCallback(() => {
    const opener = openerRef.current
    openerRef.current = null
    setViewerFileId(null)
    setOpenedFrame(null)
    if (opener !== null) restorePhotoFocus(opener.id, opener.frame)
  }, [setViewerFileId])
  const closePhotoAt = useCallback((fileId: string) => {
    const opener = openerRef.current
    openerRef.current = null
    setViewerFileId(null)
    setOpenedFrame(null)
    if (opener?.frame) restorePhotoFocus(opener.id, true)
    else restorePhotoFocus(fileId)
  }, [setViewerFileId])
  return { viewerFileId, setViewerFileId, openPhoto, openFrame, openedFrame: scopedFrame(openedFrame, scope), closePhoto, closePhotoAt, clearViewer }
}

export type PhotoViewerState = ReturnType<typeof usePhotoViewer>

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return target.matches('input:not([type=checkbox]), textarea, select')
}

function shouldClearSelection(event: KeyboardEvent): boolean {
  if (event.key !== 'Escape' || event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return false
  if (document.querySelector('dialog[open]') !== null) return false
  return !isTypingTarget(event.target)
}

export function useSelectionEscape(size: number, clearSelection: () => void) {
  useEffect(() => {
    if (size === 0) return
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!shouldClearSelection(event)) return
      event.preventDefault()
      clearSelection()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [size, clearSelection])
}

export function useDetailFocus(detailPersonId: string | null, headingRef: RefObject<HTMLHeadingElement | null>) {
  useEffect(() => {
    if (detailPersonId !== null) headingRef.current?.focus({ preventScroll: true })
  }, [detailPersonId, headingRef])
}

type PeopleListReturn = { scope: string; card: string; scrollY: number; cardTop: number }

function restoreListPosition({ card: id, scrollY, cardTop }: PeopleListReturn) {
  const card = [...document.querySelectorAll<HTMLButtonElement>('[data-person-card]')].find(item => item.dataset.personCard === id)
  const top = card === undefined ? scrollY : Math.max(0, window.scrollY + card.getBoundingClientRect().top - cardTop)
  card?.focus({ preventScroll: true })
  if (top !== window.scrollY) window.scrollTo({ top, behavior: 'instant' })
}

function usePeopleListReturn({ nav, people, allowed }: PeopleCollections) {
  const opener = useRef<PeopleListReturn | null>(null)
  const scope = JSON.stringify([nav.view, nav.mode, nav.profileId, nav.hidden, nav.deferredQuery, people.offset])
  useLayoutEffect(() => {
    const anchor = opener.current
    if (anchor === null) return
    if (!allowed || anchor.scope !== scope || people.error) {
      opener.current = null
      return
    }
    if (nav.detailPersonId !== null || !people.loaded) return
    restoreListPosition(anchor)
    opener.current = null
  }, [allowed, nav.detailPersonId, people.error, people.loaded, scope])
  return (person: Person, card: HTMLButtonElement) => {
    opener.current = { scope, card: `${person.kind}:${person.id}`, scrollY: window.scrollY, cardTop: card.getBoundingClientRect().top }
    nav.openPerson(person)
  }
}

export function usePeopleInteractions(data: PeopleCollections) {
  const { status, nav, people, faces, selection, viewer, retainDuringScopedRefresh } = data
  const openPerson = usePeopleListReturn(data)
  const { refresh: refreshStatus, refreshHealth, withdraw } = status
  const { refresh: refreshPeople } = people
  const { refresh: refreshFaces, setOffset } = faces
  const { clearSelection } = selection
  const refreshAll = useCallback(() => {
    refreshStatus()
    refreshPeople()
    refreshFaces()
  }, [refreshStatus, refreshPeople, refreshFaces])
  const refreshGlobally = useCallback(() => { clearPeopleThumbnails(); refreshAll() }, [refreshAll])
  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<{ remote: boolean; ids?: string[] } | undefined>).detail
      if (detail === undefined) return
      if (detail.remote && detail.ids === undefined) { withdraw(); refreshAll(); return }
      if (detail.ids !== undefined) { retainDuringScopedRefresh(detail.ids); refreshHealth(); refreshPeople(); refreshFaces() }
    }
    window.addEventListener(peopleInvalidatedEvent, onInvalidation)
    return () => window.removeEventListener(peopleInvalidatedEvent, onInvalidation)
  }, [refreshAll, withdraw, refreshHealth, refreshPeople, refreshFaces, retainDuringScopedRefresh])
  const switchView = (next: MainView) => { if (next !== nav.view || nav.detailPersonId !== null) nav.setView(next) }
  const backToPeople = () => nav.closePerson()
  const changeFacesOffset = useCallback((offset: number) => {
    setOffset(offset)
    clearSelection()
  }, [setOffset, clearSelection])
  const handleActionSuccess = (action: Action) => {
    discardPeopleThumbnails('ids' in action ? action.ids : [])
    selection.clearSelection()
    if (action.type === 'merge' || action.type === 'hide' || action.type === 'link' || action.type === 'unlink') {
      if (nav.detailPersonId !== null) nav.closePerson(true)
      viewer.clearViewer()
    }
  }
  return { refreshAll, refreshGlobally, switchView, openPerson, backToPeople, changeFacesOffset, handleActionSuccess }
}

export type PeopleInteractions = ReturnType<typeof usePeopleInteractions>

function peopleAllowed(statusValue: PeopleAccess | null, unavailable: boolean): boolean {
  return statusValue?.enabled === true && statusValue.indexing === true && !unavailable
}

function usePeopleProfiles(allowed: boolean, onWithdrawal: () => void) {
  const [profiles, setProfiles] = useState<PeopleProfile[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const retry = () => { setFailed(false); setAttempt(value => value + 1) }
  useEffect(() => {
    if (!allowed) { setProfiles(null); return }
    const controller = new AbortController()
    const { signal } = controller
    peopleApi.listProfiles({ signal }).then(items => {
      if (!signal.aborted) setProfiles(items.filter(item => item.peoplePolicy !== null || item.clusters > 0))
    }).catch((error: unknown) => {
      if (signal.aborted) return
      setFailed(true)
      if (isPeopleUnavailable(error)) onWithdrawal()
    })
    return () => controller.abort()
  }, [allowed, attempt, onWithdrawal])
  return { items: profiles ?? [], loading: allowed && profiles === null && !failed, failed, retry }
}

function detailView({ detailPersonId, identityId, view }: PeopleNavigationState): FaceView | null {
  if (detailPersonId !== null) return identityId === null ? 'person' : 'identity'
  return view === 'people' ? null : view
}

function usePeoplePages({ nav, allowed, onWithdrawal }: { nav: PeopleNavigationState; allowed: boolean; onWithdrawal: () => void }) {
  const faceView = detailView(nav)
  const people = usePeopleList({ allowed: allowed && faceView === null, retain: allowed && nav.detailPersonId !== null,
    mode: nav.mode, profileId: nav.profileId, hidden: nav.hidden, query: nav.deferredQuery, onWithdrawal })
  const faces = useFaceList({ allowed, faceView, personId: nav.detailPersonId, profileId: nav.profileId, frames: nav.frameMode, onWithdrawal })
  return { faceView, people, faces }
}

function usePeopleLayout({ known, allowed, nav, people }: {
  known: boolean; allowed: boolean; nav: PeopleNavigationState; people: ReturnType<typeof usePeopleList>
}) {
  const enabledSlots = useLayoutCount('people-enabled', { resolved: known ? Number(allowed) : undefined, fallback: 1 })
  const defaultGrid = nav.profileId === undefined && !nav.hidden && nav.deferredQuery === '' && people.offset === 0
  const peopleSlots = useLayoutCount(defaultGrid ? 'people' : null,
    { resolved: people.loaded ? people.people.length : undefined, fallback: DEFAULT_PLACEHOLDER_COUNT })
  return { enabledSlots, peopleSlots }
}

function usePeopleFaceWorkspace({ nav, faces, active, allowed }: { nav: PeopleNavigationState; faces: Face[]; active: boolean; allowed: boolean }) {
  const scope = JSON.stringify([nav.view, nav.identityId, nav.detailPersonId, nav.profileId, nav.frameMode, allowed])
  const selection = useFaceSelection(faces, { grouped: nav.detailPersonId !== null && !nav.frameMode, active: active && (nav.detailPersonId === null || nav.frameMode), scope })
  const derived = useFaceDerived(faces, selection.selectedIds)
  const viewer = usePhotoViewer(derived.viewerFileIds, { keepOpen: nav.detailPersonId !== null,
    scope })
  useSelectionEscape(selection.selectedIds.size, selection.clearSelection)
  return { selection, derived, viewer }
}

function retainPeoplePage(page: ReturnType<typeof usePeopleList>, scoped: boolean) {
  const previous = scoped && page.loading ? page.previous : null
  return previous === null ? { ...page, refreshing: false } : {
    ...page, data: previous, people: previous.items, total: previous.total,
    loaded: true, loading: false, refreshing: true,
  }
}

function retainFacePage(page: ReturnType<typeof useFaceList>, ids: string[] | null) {
  const previous = ids !== null && page.loading ? page.previous : null
  if (previous === null || ids === null) return { ...page, refreshing: false }
  const items = previous.items.filter(face => !ids.includes(face.id))
  return { ...page, data: { ...previous, items }, faces: items, total: previous.total, loading: false, refreshing: true }
}

function useScopedPageRetention(peoplePage: ReturnType<typeof usePeopleList>, facePage: ReturnType<typeof useFaceList>) {
  const [scopedIds, setScopedIds] = useState<string[] | null>(null)
  const retainDuringScopedRefresh = useCallback((ids: string[]) => {
    setScopedIds(current => [...new Set([...(current ?? []), ...ids])])
  }, [])
  useEffect(() => {
    if (!peoplePage.loading && !facePage.loading) setScopedIds(null)
  }, [peoplePage.loading, facePage.loading])
  return { people: retainPeoplePage(peoplePage, scopedIds !== null), faces: retainFacePage(facePage, scopedIds), retainDuringScopedRefresh }
}

export function usePeopleCollections() {
  const status = usePeopleStatus()
  const navigation = usePeopleNavigation()
  const allowed = peopleAllowed(status.access, status.unavailable)
  const profiles = usePeopleProfiles(allowed, status.withdraw)
  const { faceView, people: peoplePage, faces: facePage } = usePeoplePages({ nav: navigation, allowed, onWithdrawal: status.withdraw })
  const { people, faces, retainDuringScopedRefresh } = useScopedPageRetention(peoplePage, facePage)
  const detailPerson = faces.albumInfo?.person ?? null
  const nav = { ...navigation, detailPerson }
  const workspace = usePeopleFaceWorkspace({ nav, faces: faces.faces, active: allowed && faceView !== null && !faces.loading && !faces.refreshing, allowed })
  useDetailFocus(detailPerson?.id ?? null, nav.detailHeadingRef)
  const layout = usePeopleLayout({ known: status.access !== null, allowed, nav, people })
  return { status, nav, allowed, faceView, people, faces, profiles, retainDuringScopedRefresh, ...workspace, layout }
}

export type PeopleCollections = ReturnType<typeof usePeopleCollections>
