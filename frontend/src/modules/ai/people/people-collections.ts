import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useSelectAll, useSelectionRange } from '@/lib/collection-selection'
import { useLayoutCount } from '@/components/ui/layout-counts'
import { groupFacesByFile, isPeopleUnavailable, peopleApi, pruneFaceSelection, selectedFaces, toggleFaceSelection, uniqueFileIds, type Action, type Face, type Person, type Status } from './api'
import { faceViewFor } from './people-format'
import { useFaceList, usePeopleList } from './people-list-hooks'
import type { MainView, Notice } from './people-types'

const DEFAULT_PLACEHOLDER_COUNT = 5

export function usePeopleStatus() {
  const [status, setStatus] = useState<Status | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [unavailable, setUnavailable] = useState(false)
  const [reload, setReload] = useState(0)
  const refresh = useCallback(() => { setLoading(true); setReload((value) => value + 1) }, [])
  const retry = useCallback(() => { setUnavailable(false); setReload((value) => value + 1) }, [])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    peopleApi.getStatus({ signal: controller.signal }).then((data) => {
      if (controller.signal.aborted) return
      setStatus(data)
      setUnavailable(false)
      setError(false)
    }).catch((failure: unknown) => {
      if (controller.signal.aborted) return
      if (isPeopleUnavailable(failure)) {
        setUnavailable(true)
        setStatus(null)
      } else {
        setError(true)
      }
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [reload])

  return { status, loading, error, unavailable, refresh, retry }
}

export type PeopleStatusState = ReturnType<typeof usePeopleStatus>

export function usePeopleNavigation() {
  const [view, setView] = useState<MainView>('people')
  const [hidden, setHidden] = useState(false)
  const [query, setQuery] = useState('')
  const deferredQuery = useDeferredValue(query)
  const [peopleOffset, setPeopleOffset] = useState(0)
  const [facesOffset, setFacesOffset] = useState(0)
  const [detailPerson, setDetailPerson] = useState<Person | null>(null)
  const detailPersonId = detailPerson?.id ?? null
  const [notice, setNotice] = useState<Notice>(null)
  const revisionRef = useRef<number | null>(null)
  const detailHeadingRef = useRef<HTMLHeadingElement>(null)
  const updateQuery = useCallback((value: string) => { setQuery(value); setPeopleOffset(0) }, [])
  const clearQuery = useCallback(() => { setQuery(''); setPeopleOffset(0) }, [])
  const toggleHidden = useCallback(() => { setHidden((value) => !value); setPeopleOffset(0) }, [])
  return { view, setView, hidden, query, deferredQuery, peopleOffset, setPeopleOffset, facesOffset, setFacesOffset,
    detailPerson, detailPersonId, setDetailPerson, notice, setNotice, revisionRef, detailHeadingRef,
    updateQuery, clearQuery, toggleHidden }
}

export type PeopleNavigationState = ReturnType<typeof usePeopleNavigation>

export function useFaceSelection(faces: Face[], { grouped, active }: { grouped: boolean; active: boolean }) {
  const [storedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set())
  const selectedIds = useMemo(() => pruneFaceSelection(storedIds, faces), [storedIds, faces])
  if (selectedIds.size !== storedIds.size) setSelectedIds(selectedIds)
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

function restorePhotoFocus(opener: string) {
  window.requestAnimationFrame(() => {
    const selector = typeof CSS !== 'undefined' && 'escape' in CSS ? CSS.escape(opener) : opener
    document.querySelector<HTMLElement>(`[data-photo="${selector}"]`)?.focus({ preventScroll: true })
  })
}

export function usePhotoViewer(fileIds: readonly string[]) {
  const [viewerFileId, setViewerFileId] = useState<string | null>(null)
  const openerRef = useRef<string | null>(null)
  if (viewerFileId !== null && !fileIds.includes(viewerFileId)) setViewerFileId(null)
  const clearViewer = useCallback(() => setViewerFileId(null), [])
  const openPhoto = useCallback((fileId: string) => { openerRef.current = fileId; setViewerFileId(fileId) }, [])
  const closePhoto = useCallback(() => {
    const opener = openerRef.current
    openerRef.current = null
    setViewerFileId(null)
    if (opener !== null) restorePhotoFocus(opener)
  }, [])
  return { viewerFileId, setViewerFileId, openPhoto, closePhoto, clearViewer }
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

export function usePeopleInteractions(data: PeopleCollections) {
  const { status, nav, people, faces, selection, viewer } = data
  const refreshAll = useCallback(() => {
    status.refresh()
    people.refresh()
    faces.refresh()
  }, [status.refresh, people.refresh, faces.refresh])
  const clearFaces = useCallback(() => {
    faces.clear()
    nav.setFacesOffset(0)
    selection.clearSelection()
    viewer.clearViewer()
  }, [faces.clear, nav.setFacesOffset, selection.clearSelection, viewer.clearViewer])
  const switchView = useCallback((next: MainView) => {
    if (next === nav.view && nav.detailPersonId === null) return
    nav.setView(next)
    nav.setDetailPerson(null)
    clearFaces()
  }, [nav.view, nav.detailPersonId, nav.setView, nav.setDetailPerson, clearFaces])
  const openPerson = useCallback((person: Person) => {
    nav.setDetailPerson(person)
    clearFaces()
  }, [nav.setDetailPerson, clearFaces])
  const backToPeople = useCallback(() => {
    nav.setDetailPerson(null)
    clearFaces()
  }, [nav.setDetailPerson, clearFaces])
  const changeFacesOffset = useCallback((offset: number) => {
    nav.setFacesOffset(offset)
    selection.clearSelection()
  }, [nav.setFacesOffset, selection.clearSelection])
  const handleActionSuccess = useCallback((action: Action) => {
    selection.clearSelection()
    if (action.type === 'merge' || action.type === 'hide') {
      nav.setDetailPerson(null)
      faces.clearLoaded()
      viewer.clearViewer()
    }
    refreshAll()
  }, [selection.clearSelection, nav.setDetailPerson, faces.clearLoaded, viewer.clearViewer, refreshAll])
  return { refreshAll, clearFaces, switchView, openPerson, backToPeople, changeFacesOffset, handleActionSuccess }
}

export type PeopleInteractions = ReturnType<typeof usePeopleInteractions>

function peopleAllowed(statusValue: Status | null, unavailable: boolean): boolean {
  return statusValue?.enabled === true && statusValue.indexing === true && !unavailable
}

export function usePeopleCollections() {
  const status = usePeopleStatus()
  const nav = usePeopleNavigation()
  const statusValue = status.status
  const allowed = peopleAllowed(statusValue, status.unavailable)
  const faceView = faceViewFor(nav.detailPersonId, nav.view)
  const facePersonId = faceView === 'person' ? nav.detailPersonId : null
  const people = usePeopleList({ allowed, hidden: nav.hidden, query: nav.deferredQuery, offset: nav.peopleOffset, setOffset: nav.setPeopleOffset })
  const faces = useFaceList({ allowed, faceView, personId: facePersonId, offset: nav.facesOffset, setOffset: nav.setFacesOffset,
    revisionRef: nav.revisionRef, setDetailPerson: nav.setDetailPerson, setNotice: nav.setNotice })
  const selection = useFaceSelection(faces.faces, {
    grouped: faceView === 'person', active: allowed && faceView !== null && !faces.loading,
  })
  const derived = useFaceDerived(faces.faces, selection.selectedIds)
  const viewer = usePhotoViewer(derived.viewerFileIds)
  useSelectionEscape(selection.selectedIds.size, selection.clearSelection)
  useDetailFocus(nav.detailPersonId, nav.detailHeadingRef)
  const enabledSlots = useLayoutCount('people-enabled', { resolved: statusValue !== null ? Number(allowed) : undefined, fallback: 1 })
  const peopleSlots = useLayoutCount(!nav.hidden && nav.deferredQuery === '' && nav.peopleOffset === 0 ? 'people' : null,
    { resolved: people.loaded && !people.error ? people.people.length : undefined, fallback: DEFAULT_PLACEHOLDER_COUNT })
  return { status, nav, allowed, faceView, people, faces, selection, derived, viewer, layout: { enabledSlots, peopleSlots } }
}

export type PeopleCollections = ReturnType<typeof usePeopleCollections>
