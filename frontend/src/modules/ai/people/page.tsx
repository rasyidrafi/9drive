import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  ArrowLeft, Check, ChevronLeft, ChevronRight, Eye, EyeOff, Images, LoaderCircle, RefreshCw,
  ScanFace, Search, Undo2, UserRound, X,
} from 'lucide-react'
import { PageHeader } from '@/components/drive/PageHeader'
import { Button } from '@/components/ui/button'
import { API_URL, apiBlob, apiFetch } from '@/lib/api'
import { cn } from '@/lib/utils'
import { PersonControls, FaceControls } from './controls'
import Thumbnail from './thumbnail'
import {
  PEOPLE_PAGE_SIZE, clampOffset, errorStatus, faceDateLabel, groupFacesByFile, isStaleError,
  peopleApi, personLabel, pruneFaceSelection, selectedFaces, toggleFaceSelection, uniqueFileIds,
  type Action, type Face, type FaceView, type Person, type Run, type Status,
} from './api'

type MainView = 'people' | 'review' | 'unassigned'
type Notice = { text: string; error: boolean } | null

const plural = (amount: number, noun: string) => `${amount} ${noun}${amount === 1 ? '' : 's'}`

function successText(action: Action): string {
  switch (action.type) {
    case 'undo': return 'Your last change was undone.'
    case 'create': return 'A new person was created from the selected faces.'
    case 'confirm': return 'Faces confirmed.'
    case 'reject': return 'Faces rejected for that person.'
    case 'move': return 'Faces moved.'
    case 'split': return 'Faces split from their previous group.'
    case 'skip': return 'Review skipped for those faces.'
    case 'rename': return 'Name saved.'
    case 'hide': return action.hidden ? 'Person hidden.' : 'Person shown again.'
    case 'cover': return 'Cover updated.'
    case 'merge': return 'People merged.'
  }
}

function faceStateText(face: Face): string {
  if (face.confirmed) return face.personId ? 'Confirmed in this group' : 'Confirmed'
  if (face.suggestion) return `Suggested: ${personLabel(face.suggestion)}`
  if (face.personId) return 'In a group'
  return 'Unassigned'
}

function Pager({ label, offset, total, loading, busy, onChange }: {
  label: string
  offset: number
  total: number
  loading: boolean
  busy: boolean
  onChange: (offset: number) => void
}) {
  const page = Math.floor(offset / PEOPLE_PAGE_SIZE) + 1
  const pages = Math.max(1, Math.ceil(total / PEOPLE_PAGE_SIZE))
  const from = total === 0 ? 0 : offset + 1
  const to = Math.min(total, offset + PEOPLE_PAGE_SIZE)
  return (
    <nav aria-label={`${label} pages`} className="mt-6 flex flex-wrap items-center justify-between gap-3">
      <Button type="button" variant="outline" size="sm" disabled={busy || loading || offset <= 0}
        onClick={() => onChange(Math.max(0, offset - PEOPLE_PAGE_SIZE))}>
        <ChevronLeft size={16} aria-hidden="true" /> Previous
      </Button>
      <span role="status" className="text-sm text-dim tabular-nums">
        {total === 0 ? `No ${label.toLowerCase()} yet` : `${from}–${to} of ${total.toLocaleString()}`}
        {total > PEOPLE_PAGE_SIZE ? ` · Page ${page} of ${pages}` : ''}
      </span>
      <Button type="button" variant="outline" size="sm" disabled={busy || loading || offset + PEOPLE_PAGE_SIZE >= total}
        onClick={() => onChange(offset + PEOPLE_PAGE_SIZE)}>
        Next <ChevronRight size={16} aria-hidden="true" />
      </Button>
    </nav>
  )
}

export default function PeoplePage() {
  const [status, setStatus] = useState<Status | null>(null)
  const [statusLoading, setStatusLoading] = useState(true)
  const [statusError, setStatusError] = useState(false)
  const [unavailable, setUnavailable] = useState(false)
  const [statusReload, setStatusReload] = useState(0)

  const [view, setView] = useState<MainView>('people')
  const [hidden, setHidden] = useState(false)
  const [query, setQuery] = useState('')
  const deferredQuery = useDeferredValue(query)
  const [people, setPeople] = useState<Person[]>([])
  const [peopleTotal, setPeopleTotal] = useState(0)
  const [peopleOffset, setPeopleOffset] = useState(0)
  const [peopleLoading, setPeopleLoading] = useState(true)
  const [peopleLoaded, setPeopleLoaded] = useState(false)
  const [peopleError, setPeopleError] = useState(false)
  const [peopleReload, setPeopleReload] = useState(0)

  const [detailPerson, setDetailPerson] = useState<Person | null>(null)
  const detailPersonId = detailPerson?.id ?? null
  const [faces, setFaces] = useState<Face[]>([])
  const [facesTotal, setFacesTotal] = useState(0)
  const [facesOffset, setFacesOffset] = useState(0)
  const [facesLoading, setFacesLoading] = useState(false)
  const [facesError, setFacesError] = useState(false)
  const [facesReload, setFacesReload] = useState(0)
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set())

  const [viewerFileId, setViewerFileId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice>(null)

  const revisionRef = useRef<number | null>(null)
  const busyRef = useRef(false)
  const viewerOpenerRef = useRef<string | null>(null)
  const detailHeadingRef = useRef<HTMLHeadingElement>(null)

  const allowed = !!status?.enabled && status.indexing && !unavailable

  const refreshAll = useCallback(() => {
    setStatusReload((value) => value + 1)
    setPeopleReload((value) => value + 1)
    setFacesReload((value) => value + 1)
  }, [])

  // People status drives the unavailable / off / blocked / processing banners.
  // Settings themselves stay with the parent; this page only reads status.
  useEffect(() => {
    const controller = new AbortController()
    setStatusLoading(true)
    peopleApi.getStatus(controller.signal).then((data) => {
      if (controller.signal.aborted) return
      setStatus(data)
      setUnavailable(false)
      setStatusError(false)
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return
      if ([401, 403, 404].includes(errorStatus(error) ?? 0)) {
        setUnavailable(true)
        setStatus(null)
      } else {
        setStatusError(true)
      }
    }).finally(() => {
      if (!controller.signal.aborted) setStatusLoading(false)
    })
    return () => controller.abort()
  }, [statusReload])

  useEffect(() => {
    if (!allowed) return
    const controller = new AbortController()
    setPeopleLoading(true)
    peopleApi.listPeople(hidden, deferredQuery, peopleOffset, controller.signal).then((data) => {
      if (controller.signal.aborted) return
      setPeople(data.items)
      setPeopleTotal(data.total)
      setPeopleLoaded(true)
      setPeopleError(false)
      setPeopleLoading(false)
      if (data.total === 0) {
        if (peopleOffset !== 0) setPeopleOffset(0)
      } else if (peopleOffset >= data.total) {
        setPeopleOffset(clampOffset(data.total, peopleOffset))
      }
    }).catch(() => {
      if (controller.signal.aborted) return
      setPeople([])
      setPeopleError(true)
      setPeopleLoading(false)
    })
    return () => controller.abort()
  }, [hidden, deferredQuery, peopleOffset, peopleReload, allowed])

  const faceView: FaceView | null = detailPersonId ? 'person' : view === 'review' ? 'review' : view === 'unassigned' ? 'unassigned' : null
  const facePersonId = faceView === 'person' ? detailPersonId : null

  useEffect(() => {
    if (!faceView || !allowed) return
    const controller = new AbortController()
    setFacesLoading(true)
    peopleApi.listFaces(faceView, facePersonId, facesOffset, controller.signal).then((data) => {
      if (controller.signal.aborted) return
      revisionRef.current = data.revision
      if (faceView === 'person') {
        if (!data.person) {
          setNotice({ text: 'This person is no longer available.', error: true })
          setDetailPerson(null)
          setFaces([])
          setFacesTotal(0)
          return
        }
        setDetailPerson(data.person)
      }
      setFaces(data.items)
      setFacesTotal(data.total)
      setFacesError(false)
      setFacesLoading(false)
      if (data.total === 0) {
        if (facesOffset !== 0) setFacesOffset(0)
      } else if (facesOffset >= data.total) {
        setFacesOffset(clampOffset(data.total, facesOffset))
      }
    }).catch(() => {
      if (controller.signal.aborted) return
      setFaces([])
      setViewerFileId(null)
      setFacesError(true)
      setFacesLoading(false)
    })
    return () => controller.abort()
  }, [faceView, facePersonId, facesOffset, facesReload, allowed])

  useEffect(() => {
    setSelectedIds((current) => {
      const next = pruneFaceSelection(current, faces)
      return next.size === current.size ? current : next
    })
  }, [faces])

  const fileGroups = useMemo(() => groupFacesByFile(faces), [faces])
  const viewerFileIds = useMemo(() => uniqueFileIds(faces), [faces])
  const chosenFaces = useMemo(() => selectedFaces(faces, selectedIds), [faces, selectedIds])

  useEffect(() => {
    if (viewerFileId !== null && faces.length > 0 && !viewerFileIds.includes(viewerFileId)) {
      setViewerFileId(null)
    }
  }, [viewerFileId, viewerFileIds, faces.length])

  useEffect(() => {
    if (!selectedIds.size) return
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
      if (document.querySelector('dialog[open]')) return
      if (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.matches('input:not([type=checkbox]), textarea, select'))) return
      event.preventDefault()
      setSelectedIds(new Set())
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [selectedIds.size])

  useEffect(() => {
    if (detailPersonId) detailHeadingRef.current?.focus({ preventScroll: true })
  }, [detailPersonId])

  const run: Run = useCallback(async (action) => {
    if (busyRef.current) return false
    // Never promote a stale selection to a newer revision fetched by a
    // background status/list request. Undo is tied to the visible status.
    const revision = action.type === 'undo' ? status?.revision ?? null : revisionRef.current
    if (revision === null) {
      setNotice({ text: 'People status has not loaded yet. Refresh and try again.', error: true })
      return false
    }
    busyRef.current = true
    setBusy(true)
    setNotice(null)
    try {
      const result = await peopleApi.postAction(revision, action)
      revisionRef.current = result.revision
      setSelectedIds(new Set())
      if (action.type === 'merge' || action.type === 'hide') {
        setDetailPerson(null)
        setFaces([])
        setViewerFileId(null)
      }
      refreshAll()
      setNotice({ text: successText(action), error: false })
      return true
    } catch (error) {
      if (isStaleError(error)) {
        setSelectedIds(new Set())
        setNotice({ text: 'These people changed before your edit could be saved. The lists were refreshed — review and try again.', error: true })
      } else {
        setNotice({ text: 'Couldn’t save that change. Nothing was changed — please try again.', error: true })
      }
      refreshAll()
      return false
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }, [refreshAll, status?.revision])

  const controlsBusy = busy || !allowed || facesLoading || !!faceView && facesError || statusLoading

  function clearFaces() {
    setFaces([])
    setFacesTotal(0)
    setFacesOffset(0)
    setSelectedIds(new Set())
    setViewerFileId(null)
  }

  function switchView(next: MainView) {
    if (next === view && !detailPersonId) return
    setView(next)
    setDetailPerson(null)
    clearFaces()
  }

  function openPerson(person: Person) {
    setDetailPerson(person)
    setSelectedIds(new Set())
    setFaces([])
    setFacesTotal(0)
    setFacesOffset(0)
    setViewerFileId(null)
  }

  function backToPeople() {
    setDetailPerson(null)
    clearFaces()
  }

  const toggleFace = useCallback((id: string) => {
    setSelectedIds((current) => toggleFaceSelection(current, id))
  }, [])

  function selectFaceByClick(face: Face) {
    // A single click in Review chooses exactly that face; checkboxes elsewhere
    // (and in Review) toggle multi-selection for bulk corrections.
    if (faceView === 'review') setSelectedIds(new Set([face.id]))
    else toggleFace(face.id)
  }

  function openPhoto(fileId: string) {
    viewerOpenerRef.current = fileId
    setViewerFileId(fileId)
  }

  function closePhoto() {
    const opener = viewerOpenerRef.current
    viewerOpenerRef.current = null
    setViewerFileId(null)
    if (opener !== null) {
      window.requestAnimationFrame(() => {
        const selector = typeof CSS !== 'undefined' && 'escape' in CSS ? CSS.escape(opener) : opener
        document.querySelector<HTMLElement>(`[data-photo="${selector}"]`)?.focus({ preventScroll: true })
      })
    }
  }

  const inDetail = detailPerson !== null
  const faceControlsPerson = detailPerson

  const statusBanners = (
    <>
      {statusError && !unavailable && (
        <div role="alert" className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-surface px-4 py-3 text-sm">
          <span>{status ? 'Couldn’t refresh People status. Showing the last known status.' : 'Couldn’t load People status.'}</span>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setStatusReload((value) => value + 1)}>Try again</Button>
        </div>
      )}
      {status && !status.enabled && !unavailable && (
        <div role="status" className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-surface px-4 py-3 text-sm">
          <span>People grouping is off. Your photos are unchanged — turn grouping on in Settings to see groups here.</span>
          <Link to="/settings" className="font-semibold text-accent underline underline-offset-4">Open Settings</Link>
        </div>
      )}
      {status?.enabled && !status.indexing && (
        <p role="status" className="mb-5 rounded-xl border border-line bg-surface px-4 py-3 text-sm">
          People grouping is blocked because biometric face indexing is off. Enable it in Settings under Similarity indexing.
        </p>
      )}
      {status?.enabled && status.indexing && !status.calibrated && (
        <p role="status" className="mb-5 rounded-xl border border-line bg-surface px-4 py-3 text-sm">
          Some models lack calibration. Their faces can be organized manually under Unassigned.
        </p>
      )}
      {status && !status.healthy && (
        <p role="alert" className="mb-5 rounded-xl border border-line bg-surface px-4 py-3 text-sm">
          The grouping service is temporarily unavailable. Your photos and saved corrections are safe; lists below may be out of date.
        </p>
      )}
      {status?.enabled && status.pending > 0 && (
        <p role="status" className="mb-5 rounded-xl border border-line bg-surface px-4 py-3 text-sm">
          Grouping faces… {plural(status.pending, 'face')} pending{status.lastSyncAt ? <> · Last sync <time dateTime={status.lastSyncAt}>{new Date(status.lastSyncAt).toLocaleString()}</time></> : ''}.
        </p>
      )}
    </>
  )

  if (!allowed && !unavailable) {
    return <div className="people-page"><PageHeader title="People" />{statusBanners}
      {statusLoading && <p role="status">Checking People status…</p>}
    </div>
  }
  if (unavailable) {
    return (
      <div className="people-page">
        <PageHeader title="People" />
        {statusBanners}
        <div className="grid justify-items-center gap-4 py-16 text-center text-dim">
          <ScanFace size={32} aria-hidden="true" />
          <p className="max-w-md text-sm">People isn’t available for this account yet. Nothing here has been created or changed.</p>
          <Button type="button" variant="outline" onClick={() => { setUnavailable(false); setStatusReload((value) => value + 1) }}>
            <RefreshCw size={16} aria-hidden="true" /> Try again
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="people-page">
      <PageHeader
        title="People"
        actions={(
          <>
            {!inDetail && view === 'people' && (
              <label className="flex h-[38px] w-[min(270px,100%)] items-center gap-2 rounded-[22px] border border-line bg-inset px-3 text-[13px] text-dim focus-within:border-focus">
                <Search size={16} aria-hidden="true" />
                <input
                  type="search"
                  aria-label="Search people by name"
                  placeholder="Search by name" maxLength={191}
                  value={query}
                  className="min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-dim"
                  onChange={(event) => { setQuery(event.target.value); setPeopleOffset(0) }}
                  onKeyDown={(event) => { if (event.key === 'Escape' && query) { event.stopPropagation(); setQuery(''); setPeopleOffset(0) } }}
                />
                {query && (
                  <button type="button" aria-label="Clear people search" className="inline-flex shrink-0 items-center justify-center rounded-full p-0.5 hover:bg-line hover:text-ink"
                    onClick={() => { setQuery(''); setPeopleOffset(0) }}>
                    <X size={14} aria-hidden="true" />
                  </button>
                )}
              </label>
            )}
            {status?.canUndo && (
              <Button type="button" variant="outline" disabled={controlsBusy} onClick={() => void run({ type: 'undo' })}>
                <Undo2 size={16} aria-hidden="true" /> Undo
              </Button>
            )}
            <Button type="button" variant="ghost" size="icon" aria-label="Refresh people" disabled={busy}
              onClick={() => { setNotice(null); refreshAll() }}>
              <RefreshCw size={18} aria-hidden="true" className={statusLoading || peopleLoading || facesLoading ? 'animate-spin' : undefined} />
            </Button>
          </>
        )}
      />

      {statusLoading && !status && <p role="status" className="mb-5 text-sm text-dim">Checking People status…</p>}
      {statusBanners}

      {notice && (
        <div role={notice.error ? 'alert' : 'status'}
          className={cn('mb-5 flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm',
            notice.error ? 'border-danger/40 bg-danger/10 text-danger' : 'border-line bg-inset text-ink')}>
          <span>{notice.text}</span>
          <button type="button" aria-label="Dismiss notice" className="shrink-0 rounded-md p-0.5 hover:bg-line" onClick={() => setNotice(null)}>
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      )}

      {inDetail ? (
        <section aria-labelledby="people-detail-title">
          <Button type="button" variant="ghost" size="sm" className="-ml-2 mb-3" onClick={backToPeople}>
            <ArrowLeft size={16} aria-hidden="true" /> Back to people
          </Button>
          <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h2 id="people-detail-title" ref={detailHeadingRef} tabIndex={-1} className="text-lg font-semibold text-ink outline-none">
              {personLabel(detailPerson)}
            </h2>
            <span className="text-sm text-dim">{plural(detailPerson.photoCount, 'photo')}</span>
            {detailPerson.hidden && <span className="text-sm text-dim">· Hidden</span>}
            {detailPerson.manualCover && <span className="text-sm text-dim">· Manual cover</span>}
          </div>
          <div className="mb-5">
            <PersonControls person={detailPerson} run={run} busy={controlsBusy} />
          </div>

          {chosenFaces.length > 0 && (
            <section aria-label="Selected face actions" className="mb-5 rounded-xl border border-line bg-surface p-4">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-semibold" aria-live="polite">{plural(chosenFaces.length, 'face')} selected</p>
                <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setSelectedIds(new Set())}>Clear selection</Button>
              </div>
              <FaceControls faces={chosenFaces} person={faceControlsPerson} run={run} busy={controlsBusy} />
            </section>
          )}

          {facesLoading && faces.length === 0 ? (
            <p role="status" className="py-10 text-center text-sm text-dim">Loading photos…</p>
          ) : facesError && faces.length === 0 ? (
            <div role="alert" className="grid justify-items-center gap-3 py-10 text-center">
              <p className="text-sm text-danger">Couldn’t load this person’s photos.</p>
              <Button type="button" variant="outline" size="sm" onClick={() => setFacesReload((value) => value + 1)}>Try again</Button>
            </div>
          ) : faces.length === 0 ? (
            <p role="status" className="py-10 text-center text-sm text-dim">No photos for this person yet.</p>
          ) : (
            <>
              {facesError && <p role="alert" className="mb-4 text-sm text-danger">Couldn’t refresh photos. Showing the last loaded photos.</p>}
              <div className="grid grid-cols-2 gap-x-5 gap-y-7 min-[761px]:grid-cols-3 lg:grid-cols-4" aria-label="Photos timeline">
                {fileGroups.map((group) => {
                  const first = group.faces[0]!
                  const dateLabel = faceDateLabel(first.date)
                  return (
                    <article key={group.fileId} className="min-w-0">
                      <button type="button" data-photo={group.fileId}
                        className="group relative block w-full overflow-hidden rounded-xl bg-inset text-left shadow-[var(--shadow-paper)] transition-transform duration-200 hover:-translate-y-[3px] motion-reduce:transform-none"
                        aria-label={`View photo${dateLabel ? ` from ${dateLabel}` : ''} with ${plural(group.faces.length, 'face')}`}
                        onClick={() => openPhoto(group.fileId)}>
                        <span className="block aspect-[16/10]">
                          <Thumbnail id={first.id} alt="" className="size-full" />
                        </span>
                        <span className="absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-md bg-black/65 px-2 py-1 text-xs text-white">
                          <Eye size={13} aria-hidden="true" /> View photo
                        </span>
                      </button>
                      {dateLabel && <p className="mt-1.5 text-xs text-dim"><time dateTime={first.date}>{dateLabel}</time></p>}
                      <ul className="mt-2 flex flex-wrap gap-2" aria-label="Faces in this photo">
                        {group.faces.map((face) => {
                          const selected = selectedIds.has(face.id)
                          return (
                            <li key={face.id}>
                              <span className={cn('relative block overflow-hidden rounded-lg', selected && 'ring-2 ring-accent ring-offset-2 ring-offset-paper')}>
                                <button type="button" aria-pressed={selected}
                                  aria-label={`${selected ? 'Deselect' : 'Select'} face — ${faceStateText(face)}`}
                                  className="block size-16 sm:size-20" onClick={() => selectFaceByClick(face)}>
                                  <Thumbnail id={face.id} alt="" className="size-full" />
                                  {selected && (
                                    <span className="absolute inset-0 flex items-start justify-end bg-accent/25 p-1 text-white" aria-hidden="true">
                                      <Check size={16} strokeWidth={3} />
                                    </span>
                                  )}
                                </button>
                                <input type="checkbox" checked={selected} aria-label={`Select face — ${faceStateText(face)}`}
                                  className="absolute bottom-1 left-1 size-4 accent-primary" onChange={() => toggleFace(face.id)} />
                              </span>
                              <span className="mt-1 block max-w-20 truncate text-[11px] text-dim" title={faceStateText(face)}>{faceStateText(face)}</span>
                            </li>
                          )
                        })}
                      </ul>
                    </article>
                  )
                })}
              </div>
            </>
          )}
          {facesTotal > 0 && (
            <Pager label="Photos" offset={facesOffset} total={facesTotal} loading={facesLoading} busy={busy}
              onChange={(offset) => { setFacesOffset(offset); setSelectedIds(new Set()) }} />
          )}
        </section>
      ) : (
        <>
          <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
            <div className="flex flex-wrap gap-1" role="group" aria-label="People view">
              {([
                ['people', 'People'],
                ['review', status ? `Review (${status.review.toLocaleString()})` : 'Review'],
                ['unassigned', 'Unassigned'],
              ] as const).map(([value, label]) => (
                <button key={value} type="button" aria-pressed={view === value} aria-current={view === value ? 'page' : undefined}
                  className={cn('inline-flex h-10 items-center rounded-[10px] px-3 text-sm',
                    view === value ? 'bg-selected font-semibold text-ink' : 'text-dim hover:bg-inset hover:text-ink')}
                  onClick={() => switchView(value)}>
                  {label}
                </button>
              ))}
            </div>
            {view === 'people' && (
              <button type="button" aria-pressed={hidden}
                className={cn('inline-flex h-10 items-center gap-2 rounded-[10px] px-3 text-sm',
                  hidden ? 'bg-selected font-semibold text-ink' : 'text-dim hover:bg-inset hover:text-ink')}
                onClick={() => { setHidden((value) => !value); setPeopleOffset(0) }}>
                {hidden ? <Eye size={16} aria-hidden="true" /> : <EyeOff size={16} aria-hidden="true" />}
                {hidden ? 'Showing hidden people' : 'Hidden people'}
              </button>
            )}
            <p className="sr-only" aria-live="polite">
              {view === 'people'
                ? peopleTotal
                  ? `${plural(peopleTotal, 'person')} ${hidden ? 'hidden' : 'shown'}${deferredQuery.trim() ? ` matching “${deferredQuery.trim()}”` : ''}`
                  : ''
                : view === 'review'
                  ? status ? `${plural(status.review, 'face')} waiting for review` : ''
                  : facesTotal ? `${plural(facesTotal, 'unassigned face')}` : ''}
            </p>
          </div>

          {view === 'people' && (
            <>
              <h2 className="mb-4 text-lg font-semibold text-ink">{hidden ? 'Hidden people' : 'People'}</h2>
              {peopleLoading && !peopleLoaded ? (
                <p role="status" className="py-14 text-center text-sm text-dim">Loading people…</p>
              ) : peopleError && people.length === 0 ? (
                <div role="alert" className="grid justify-items-center gap-3 py-14 text-center">
                  <p className="text-sm text-danger">Couldn’t load people right now.</p>
                  <Button type="button" variant="outline" size="sm" onClick={() => setPeopleReload((value) => value + 1)}>Try again</Button>
                </div>
              ) : people.length === 0 ? (
                <div className="grid justify-items-center gap-3 py-14 text-center text-dim">
                  <Images size={32} aria-hidden="true" />
                  {deferredQuery.trim() ? (
                    <>
                      <p className="max-w-md text-sm">No people match “{deferredQuery.trim()}”{hidden ? ' among hidden people' : ''}.</p>
                      <Button type="button" variant="outline" size="sm" onClick={() => { setQuery(''); setPeopleOffset(0) }}>Clear search</Button>
                    </>
                  ) : hidden ? (
                    <p className="max-w-md text-sm">No hidden people. Hide someone from their page and they’ll collect here.</p>
                  ) : (
                    <p className="max-w-md text-sm">No people yet. Faces found in your photos will be grouped here once People grouping is on.</p>
                  )}
                </div>
              ) : (
                <>
                  {peopleError && <p role="alert" className="mb-4 text-sm text-danger">Couldn’t refresh people. Showing the last loaded list.</p>}
                  <div className="grid grid-cols-2 gap-x-5 gap-y-7 min-[761px]:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5" aria-label={hidden ? 'Hidden people' : 'People'}>
                    {people.map((person) => {
                      const label = personLabel(person)
                      return (
                        <article key={person.id} className="min-w-0">
                          <button type="button" onClick={() => openPerson(person)}
                            className="group block w-full text-left"
                            aria-label={`View ${label}: ${plural(person.photoCount, 'photo')}`}>
                            <span className="relative block aspect-[16/10] overflow-hidden rounded-xl bg-inset shadow-[var(--shadow-paper)] transition-transform duration-200 group-hover:-translate-y-[3px] motion-reduce:transform-none">
                              {person.coverId ? (
                                <Thumbnail id={person.coverId} alt="" className="size-full" />
                              ) : (
                                <span className="flex size-full items-center justify-center text-dim" aria-hidden="true"><UserRound size={36} strokeWidth={1.25} /></span>
                              )}
                              {person.hidden && (
                                <span className="absolute top-2 left-2 inline-flex items-center gap-1 rounded-md bg-black/65 px-2 py-1 text-xs text-white">
                                  <EyeOff size={12} aria-hidden="true" /> Hidden
                                </span>
                              )}
                            </span>
                            <span className="mt-2 block truncate text-sm font-semibold text-ink" title={label}>{label}</span>
                            <span className="block text-xs text-dim tabular-nums">
                              {plural(person.photoCount, 'photo')}{person.manualCover ? ' · Manual cover' : ''}
                            </span>
                          </button>
                        </article>
                      )
                    })}
                  </div>
                </>
              )}
              {peopleTotal > 0 && (
                <Pager label="People" offset={peopleOffset} total={peopleTotal} loading={peopleLoading} busy={busy} onChange={setPeopleOffset} />
              )}
            </>
          )}

          {(view === 'review' || view === 'unassigned') && (
            <>
              <h2 className="mb-4 text-lg font-semibold text-ink">{view === 'review' ? 'Review faces' : 'Unassigned faces'}</h2>
              {view === 'review' && (
                <p className="mb-4 max-w-prose text-sm text-dim">
                  Click a face to review just that one, or use its checkbox to choose several. Answering “Yes” or “No” uses the suggested person; “Choose another person” and “Create person” correct the grouping.
                </p>
              )}
              {chosenFaces.length > 0 && (
                <section aria-label="Selected face actions" className="mb-5 rounded-xl border border-line bg-surface p-4">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <p className="text-sm font-semibold" aria-live="polite">
                      {plural(chosenFaces.length, 'face')} selected{view === 'review' && chosenFaces.length === 1 ? ` — ${faceStateText(chosenFaces[0]!)}` : ''}
                    </p>
                    <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setSelectedIds(new Set())}>Clear selection</Button>
                  </div>
                  <FaceControls faces={chosenFaces} person={null} run={run} busy={controlsBusy} />
                </section>
              )}
              {facesLoading && faces.length === 0 ? (
                <p role="status" className="py-14 text-center text-sm text-dim">Loading faces…</p>
              ) : facesError && faces.length === 0 ? (
                <div role="alert" className="grid justify-items-center gap-3 py-14 text-center">
                  <p className="text-sm text-danger">Couldn’t load faces right now.</p>
                  <Button type="button" variant="outline" size="sm" onClick={() => setFacesReload((value) => value + 1)}>Try again</Button>
                </div>
              ) : faces.length === 0 ? (
                <p role="status" className="py-14 text-center text-sm text-dim">
                  {view === 'review' ? 'Nothing waiting for review right now.' : 'No unassigned faces. Every grouped face belongs to a person.'}
                </p>
              ) : (
                <>
                  {facesError && <p role="alert" className="mb-4 text-sm text-danger">Couldn’t refresh faces. Showing the last loaded faces.</p>}
                  <div className="grid grid-cols-2 gap-x-5 gap-y-7 min-[761px]:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5"
                    aria-label={view === 'review' ? 'Faces awaiting review' : 'Unassigned faces'}>
                    {faces.map((face) => {
                      const selected = selectedIds.has(face.id)
                      const dateLabel = faceDateLabel(face.date)
                      return (
                        <article key={face.id} data-selected={selected || undefined}
                          className={cn('relative min-w-0 rounded-xl', selected && 'bg-selected')}>
                          <span className={cn('block overflow-hidden rounded-xl', selected && 'ring-2 ring-accent ring-offset-2 ring-offset-paper')}>
                            <button type="button" data-face={face.id} aria-pressed={selected}
                              aria-label={`${selected ? 'Deselect' : 'Select'} face — ${faceStateText(face)}${dateLabel ? `, ${dateLabel}` : ''}`}
                              className="block w-full text-left" onClick={() => selectFaceByClick(face)}>
                              <span className="block aspect-[4/3]"><Thumbnail id={face.id} alt="" className="size-full" /></span>
                            </button>
                          </span>
                          <input type="checkbox" checked={selected} aria-label={`Select face — ${faceStateText(face)}`}
                            className="absolute top-2 left-2 size-4 accent-primary" onChange={() => toggleFace(face.id)} />
                          <button type="button" data-photo={face.fileId}
                            className="absolute top-2 right-2 inline-flex items-center gap-1 rounded-md bg-black/65 px-2 py-1 text-xs text-white"
                            aria-label={`View full photo${dateLabel ? ` from ${dateLabel}` : ''}`}
                            onClick={() => openPhoto(face.fileId)}>
                            <Eye size={13} aria-hidden="true" /> Photo
                          </button>
                          <p className="mt-2 truncate text-sm font-semibold text-ink" title={faceStateText(face)}>{faceStateText(face)}</p>
                          {dateLabel && <p className="text-xs text-dim"><time dateTime={face.date}>{dateLabel}</time></p>}
                        </article>
                      )
                    })}
                  </div>
                </>
              )}
              {facesTotal > 0 && (
                <Pager label={view === 'review' ? 'Review faces' : 'Unassigned faces'} offset={facesOffset} total={facesTotal}
                  loading={facesLoading} busy={busy}
                  onChange={(offset) => { setFacesOffset(offset); setSelectedIds(new Set()) }} />
              )}
            </>
          )}
        </>
      )}

      {viewerFileId !== null && viewerFileIds.includes(viewerFileId) && (
        <PhotoViewer
          fileIds={viewerFileIds}
          fileId={viewerFileId}
          facesByFile={new Map(fileGroups.map((group) => [group.fileId, group.faces]))}
          selectedIds={selectedIds}
          onSelect={setViewerFileId}
          onToggleFace={toggleFace}
          onClose={closePhoto}
        />
      )}
      {busy && (
        <p role="status" className="mt-4 inline-flex items-center gap-2 text-sm text-dim">
          <LoaderCircle size={16} aria-hidden="true" className="animate-spin" /> Saving…
        </p>
      )}
    </div>
  )
}

function PhotoViewer({ fileIds, fileId, facesByFile, selectedIds, onSelect, onToggleFace, onClose }: {
  fileIds: readonly string[]
  fileId: string
  facesByFile: ReadonlyMap<string, Face[]>
  selectedIds: ReadonlySet<string>
  onSelect: (fileId: string) => void
  onToggleFace: (faceId: string) => void
  onClose: () => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const index = fileIds.indexOf(fileId)
  const faces = facesByFile.get(fileId) ?? []
  const first = faces[0]
  const dateLabel = first ? faceDateLabel(first.date) : null
  const title = dateLabel ? `Photo from ${dateLabel}` : 'Photo'

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) dialog.showModal()
    return () => { if (dialog?.open) dialog.close() }
  }, [])

  if (index < 0) return null
  const step = (delta: number) => onSelect(fileIds[(index + delta + fileIds.length) % fileIds.length]!)

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="people-photo-title"
      className="m-auto max-h-[calc(100dvh-2rem)] w-[94%] max-w-4xl overflow-y-auto rounded-[14px] border border-line bg-surface p-4 text-ink shadow-[var(--shadow-menu)] backdrop:bg-black/50 sm:p-5"
      onCancel={(event) => { event.preventDefault(); onClose() }}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.altKey || event.metaKey || event.ctrlKey) return
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault()
          step(event.key === 'ArrowLeft' ? -1 : 1)
        }
      }}
    >
      <div className="mb-3 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="people-photo-title" className="truncate text-lg font-semibold">{title}</h2>
          <p className="text-sm text-dim" aria-live="polite">
            {index + 1} of {fileIds.length}{faces.length > 0 ? ` · ${plural(faces.length, 'face')} in this photo` : ''}
          </p>
        </div>
        <Button type="button" variant="ghost" size="icon" aria-label="Close photo" onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </Button>
      </div>

      <div className="flex max-h-[62dvh] items-center justify-center overflow-hidden rounded-xl bg-inset">
        <ViewerPreview key={fileId} fileId={fileId} alt={title} />
      </div>

      {faces.length > 0 && (
        <div className="mt-4">
          <h3 className="mb-2 text-sm font-semibold">Faces in this photo</h3>
          <ul className="flex flex-wrap gap-3">
            {faces.map((face) => {
              const selected = selectedIds.has(face.id)
              return (
                <li key={face.id}>
                  <button type="button" aria-pressed={selected}
                    aria-label={`${selected ? 'Deselect' : 'Select'} face — ${faceStateText(face)}`}
                    className={cn('block overflow-hidden rounded-lg ring-offset-2 ring-offset-surface', selected && 'ring-2 ring-accent')}
                    onClick={() => onToggleFace(face.id)}>
                    <span className="block size-20"><Thumbnail id={face.id} alt="" className="size-full" /></span>
                  </button>
                  <span className="mt-1 block max-w-20 truncate text-[11px] text-dim" title={faceStateText(face)}>{faceStateText(face)}</span>
                </li>
              )
            })}
          </ul>
        </div>
      )}

      {fileIds.length > 1 && (
        <div className="mt-4 flex items-center justify-between gap-3">
          <Button type="button" variant="outline" size="icon" aria-label="Previous photo" onClick={() => step(-1)}>
            <ChevronLeft size={18} aria-hidden="true" />
          </Button>
          <span className="text-sm text-dim tabular-nums">{index + 1} / {fileIds.length}</span>
          <Button type="button" variant="outline" size="icon" aria-label="Next photo" onClick={() => step(1)}>
            <ChevronRight size={18} aria-hidden="true" />
          </Button>
        </div>
      )}
    </dialog>
  )
}

/** Full photo through the existing preview-token flow, with the authenticated thumbnail as an explicit fallback. */
function ViewerPreview({ fileId, alt }: { fileId: string; alt: string }) {
  const [url, setUrl] = useState('')
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setUrl('')
    setReady(false)
    setFailed(false)
    apiFetch<{ path: string }>(`/files/${encodeURIComponent(fileId)}/preview-token`, { method: 'POST', signal })
      .then(({ path }) => { if (!signal.aborted) setUrl(`${API_URL}${path}`) })
      .catch(() => { if (!signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [fileId])

  if (failed) return <ReducedPhotoPreview fileId={fileId} alt={alt} />
  return (
    <>
      {!ready && <p role="status" className="p-6 text-sm text-dim">Loading preview…</p>}
      {url && (
        <img src={url} alt={alt} referrerPolicy="no-referrer" className="max-h-[62dvh] max-w-full object-contain"
          onLoad={() => setReady(true)} onError={() => setFailed(true)} />
      )}
    </>
  )
}

function ReducedPhotoPreview({ fileId, alt }: { fileId: string; alt: string }) {
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    let url: string | undefined
    apiBlob(`/files/${encodeURIComponent(fileId)}/thumbnail`, { signal: controller.signal })
      .then((blob) => {
        if (controller.signal.aborted) return
        url = URL.createObjectURL(blob)
        setSrc(url)
      })
      .catch(() => { if (!controller.signal.aborted) setSrc('') })
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [fileId])

  if (src === null) return <p role="status" className="p-6 text-sm text-dim">Loading thumbnail…</p>
  if (!src) return <p role="alert" className="p-6 text-sm text-danger">Unable to preview this photo.</p>
  return (
    <span className="relative block">
      <img src={src} alt={alt} className="max-h-[62dvh] max-w-full object-contain" />
      <span className="absolute bottom-2 rounded-md bg-black/75 px-3 py-2 text-sm text-white" role="status">Thumbnail only · Original preview unavailable</span>
    </span>
  )
}

export { PEOPLE_PAGE_SIZE }
