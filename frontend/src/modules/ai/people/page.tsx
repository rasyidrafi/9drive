import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { ArrowLeft, Eye, EyeOff, RefreshCw, Undo2 } from 'lucide-react'
import { PageHeader } from '@/components/drive/PageHeader'
import { FetchedFileInfo } from '@/components/drive/FileDetailsDrawer'
import { useImageDimensions } from '@/components/drive/use-image-dimensions'
import { Button } from '@/components/ui/button'
import { useToast } from '@/components/ui/toast'
import { SearchField } from '@/components/ui/search-field'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { API_URL, apiFetch } from '@/lib/api'
import { PersonControls, FaceControls } from './controls'
import { PEOPLE_PAGE_SIZE, isStaleError, peopleApi, personLabel, type Action, type Face, type Person, type Run } from './api'
import { photoViewerTitle, plural, successText, visibleViewerFile } from './people-format'
import { usePeopleCollections, usePeopleInteractions, type PeopleCollections, type PeopleInteractions } from './people-collections'
import { PeopleViewContent } from './people-face-parts'
import { PeopleHistory, PeopleNotice, PeopleSaving, PeopleStatusBanners, PeopleUnavailableScreen } from './people-status-ui'
import { PeopleLiveSummary, PeopleViewButton, PersonPhotos } from './people-view-parts'
import { PhotoViewerFaceList, PhotoViewerHeader, PhotoViewerNav, ReducedPhotoPreview } from './people-viewer-parts'
import { NamedAlbumQuestions } from './named-album-questions'
import './people.css'

const MAX_PEOPLE_QUERY_LENGTH = 191

type PeopleActionState = { busy: boolean; run: Run }

function actionFailureNotice(error: unknown) {
  if (error instanceof Error && 'code' in error && error.code === 'PEOPLE_UNDO_CONFLICT') {
    return { clearSelection: false, text: `Couldn’t undo the latest People change. ${error.message}` }
  }
  if (isStaleError(error)) return { clearSelection: true, text: 'These people changed before your edit could be saved. The lists were refreshed — review and try again.' }
  return { clearSelection: false, text: 'Couldn’t save that change. Nothing was changed — please try again.' }
}

function actionRevision({ type, questionRevision, statusRevision, listRevision }: {
  type: Action['type']; questionRevision: number | undefined; statusRevision: number | null; listRevision: number | null
}) {
  if (questionRevision !== undefined || type === 'separate') {
    return questionRevision === statusRevision ? statusRevision : null
  }
  return type === 'undo' ? statusRevision : listRevision
}

function usePeopleAction(data: PeopleCollections, actions: PeopleInteractions) {
  const { toast, notify } = useToast()
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const { nav, selection, status } = data
  const statusReady = data.allowed && !status.error && !status.loading
  const statusRevision = statusReady ? status.status?.revision ?? null : null
  const canUndo = statusReady && status.status?.canUndo === true
  const updateBusy = useCallback((value: boolean) => { busyRef.current = value; setBusy(value) }, [])
  const run: Run = useCallback(async (action, questionRevision) => {
    if (busyRef.current || (action.type === 'undo' && !canUndo)) return false
    const revision = actionRevision({ type: action.type, questionRevision, statusRevision, listRevision: nav.revisionRef.current })
    if (revision === null) {
      nav.setNotice({ text: 'People status has not loaded yet. Refresh and try again.', error: true })
      return false
    }
    updateBusy(true)
    nav.setNotice(null)
    try {
      const result = await peopleApi.postAction({ revision, action })
      nav.revisionRef.current = result.revision
      actions.handleActionSuccess(action)
      notify(successText(action))
      return true
    } catch (error) {
      const failure = actionFailureNotice(error)
      if (failure.clearSelection) selection.setSelectedIds(new Set<string>())
      nav.setNotice({ text: failure.text, error: true })
      actions.refreshAll()
      return false
    } finally {
      updateBusy(false)
    }
  }, [actions, canUndo, nav, notify, selection, statusRevision, updateBusy])
  return { busy, run, toast }
}

function selectFaceByClick(face: Face, data: PeopleCollections) {
  if (data.selection.selectedIds.size) data.selection.toggleFace(face.id)
  else data.viewer.openPhoto(face.fileId)
}

function PeopleSearchField({ query, onChange }: { query: string; onChange: (value: string) => void }) {
  return (
    <div className="people-search">
      <SearchField label="Search people by name" placeholder="Search by name" clearLabel="Clear people search"
        value={query} onChange={onChange} maxLength={MAX_PEOPLE_QUERY_LENGTH} />
    </div>
  )
}

function PeopleHeader({ data, actions, action, controlsBusy }: {
  data: PeopleCollections; actions: PeopleInteractions; action: PeopleActionState; controlsBusy: boolean
}) {
  const { nav, status, people, faces } = data
  const showSearch = nav.detailPerson === null && nav.view === 'people'
  const spinning = status.loading || people.loading || faces.loading
  const canUndo = status.status?.canUndo === true
  return (
    <PageHeader title="People" actions={
      <div className="people-header-actions">
        {showSearch && <PeopleSearchField query={nav.query} onChange={nav.updateQuery} />}
        {canUndo && <Button type="button" variant="outline" disabled={controlsBusy || status.error} onClick={() => { void action.run({ type: 'undo' }) }}><Undo2 size={16} aria-hidden="true" /> Undo latest change</Button>}
        <Button type="button" variant="ghost" size="icon" aria-label="Refresh people" title="Refresh people" disabled={action.busy} onClick={() => { nav.setNotice(null); actions.refreshAll() }}>
          <RefreshCw size={18} aria-hidden="true" className={spinning ? 'animate-spin' : undefined} />
        </Button>
      </div>
    } />
  )
}

function HiddenToggle({ hidden, onToggle }: { hidden: boolean; onToggle: () => void }) {
  return (
    <button type="button" aria-pressed={hidden} onClick={onToggle}
      className={cn('inline-flex h-10 items-center gap-2 rounded-[10px] px-3 text-sm', hidden ? 'bg-selected font-semibold text-ink' : 'text-dim hover:bg-inset hover:text-ink')}>
      {hidden ? <Eye size={16} aria-hidden="true" /> : <EyeOff size={16} aria-hidden="true" />}
      {hidden ? 'Showing hidden people' : 'Hidden people'}
    </button>
  )
}

function PeopleViewTabs({ data, actions }: { data: PeopleCollections; actions: PeopleInteractions }) {
  const { nav, status } = data
  const reviewCount = status.status?.review
  const reviewLabel = reviewCount !== undefined ? `Review (${reviewCount.toLocaleString()})` : 'Review'
  return (
    <div className="people-tab-bar">
      <div className="people-tabs" role="group" aria-label="People view">
        <PeopleViewButton value="people" label="People" active={nav.view === 'people'} onSelect={actions.switchView} />
        <PeopleViewButton value="review" label={reviewLabel} active={nav.view === 'review'} onSelect={actions.switchView} />
        <PeopleViewButton value="unassigned" label="Unassigned" active={nav.view === 'unassigned'} onSelect={actions.switchView} />
      </div>
      <div className="people-tab-options">
        {nav.view === 'people' && <HiddenToggle hidden={nav.hidden} onToggle={nav.toggleHidden} />}
        <PeopleLiveSummary data={data} />
      </div>
    </div>
  )
}

function DetailFaceSelection({ chosenFaces, person, run, busy, controlsBusy, onClear }: {
  chosenFaces: Face[]; person: Person; run: Run; busy: boolean; controlsBusy: boolean; onClear: () => void
}) {
  if (chosenFaces.length === 0) return null
  return (
    <section aria-label="Selected face actions" className="mb-5 rounded-xl border border-line bg-surface p-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold" aria-live="polite">{plural(chosenFaces.length, 'face')} selected</p>
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onClear}>Clear selection</Button>
      </div>
      <FaceControls faces={chosenFaces} person={person} run={run} busy={controlsBusy} />
    </section>
  )
}

function PersonDetail({ data, actions, action, controlsBusy, onSelectFace }: {
  data: PeopleCollections; actions: PeopleInteractions; action: PeopleActionState; controlsBusy: boolean; onSelectFace: (face: Face) => void
}) {
  const { nav, derived, selection } = data
  const { run, busy } = action
  const detailPerson = nav.detailPerson
  if (detailPerson === null) return null
  return (
    <section aria-labelledby="people-detail-title">
      <Button type="button" variant="ghost" size="sm" className="-ml-2 mb-3" onClick={actions.backToPeople}><ArrowLeft size={16} aria-hidden="true" /> Back to people</Button>
      <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id="people-detail-title" ref={nav.detailHeadingRef} tabIndex={-1} className="text-lg font-semibold text-ink outline-none">{personLabel(detailPerson)}</h2>
        <span className="text-sm text-dim">{plural(detailPerson.photoCount, 'file')}</span>
        {detailPerson.provisional && <span className="text-sm text-dim">· Candidate pair</span>}
        {detailPerson.hidden && <span className="text-sm text-dim">· Hidden</span>}
        {detailPerson.manualCover && <span className="text-sm text-dim">· Manual cover</span>}
      </div>
      <div className="mb-5"><PersonControls person={detailPerson} run={run} busy={controlsBusy} /></div>
      <DetailFaceSelection chosenFaces={derived.chosenFaces} person={detailPerson} run={run} busy={busy} controlsBusy={controlsBusy} onClear={selection.clearSelection} />
      <PersonPhotos data={data} interactions={actions} busy={busy} onSelectFace={onSelectFace} />
    </section>
  )
}

function handlePhotoViewerKeyDown(event: ReactKeyboardEvent<HTMLDialogElement>, navigate: (delta: number) => void) {
  event.stopPropagation()
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return
  if (event.altKey || event.ctrlKey || event.metaKey) return
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
  event.preventDefault()
  navigate(event.key === 'ArrowLeft' ? -1 : 1)
}

function PhotoViewer({ fileIds, fileId, facesByFile, selectedIds, onSelect, onToggleFace, onClose }: {
  fileIds: readonly string[]; fileId: string; facesByFile: ReadonlyMap<string, Face[]>; selectedIds: ReadonlySet<string>
  onSelect: (fileId: string) => void; onToggleFace: (faceId: string) => void; onClose: () => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [details, setDetails] = useState(false)
  const { dimensions, measureOriginal } = useImageDimensions(fileId)
  const index = fileIds.indexOf(fileId)
  const faces = facesByFile.get(fileId) ?? []
  const title = photoViewerTitle(faces.at(0))
  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) return
    if (!dialog.open) dialog.showModal()
    return () => { if (dialog.open) dialog.close() }
  }, [])
  if (index < 0) return null
  const step = (delta: number) => {
    const nextFileId = fileIds.at((index + delta + fileIds.length) % fileIds.length)
    if (nextFileId !== undefined) onSelect(nextFileId)
  }
  return (
    <dialog ref={dialogRef} aria-labelledby="people-photo-title"
      className="m-auto max-h-[calc(100dvh-2rem)] w-[94%] max-w-4xl overflow-y-auto rounded-[14px] border border-line bg-surface p-4 text-ink shadow-[var(--shadow-menu)] backdrop:bg-black/50 sm:p-5"
      onCancel={(event) => { event.preventDefault(); onClose() }} onKeyDown={(event) => handlePhotoViewerKeyDown(event, step)}>
      <PhotoViewerHeader title={title} index={index} total={fileIds.length} faceCount={faces.length} onClose={onClose} />
      <div className="flex max-h-[62dvh] items-center justify-center overflow-hidden rounded-xl bg-inset"><ViewerPreview key={fileId} fileId={fileId} alt={title} measure={measureOriginal} /></div>
      <div className="mt-3 flex gap-2" role="group" aria-label="Photo information">
        <Button size="sm" variant="ghost" aria-pressed={!details} onClick={() => setDetails(false)}>People</Button>
        <Button size="sm" variant="ghost" aria-pressed={details} onClick={() => setDetails(true)}>File details</Button>
        <a className="ml-auto self-center text-sm underline" href={`/gallery?photo=${encodeURIComponent(fileId)}`} target="_blank" rel="noopener noreferrer">Open in Gallery</a>
      </div>
      {details && <FetchedFileInfo key={fileId} fileId={fileId} file={{ id: fileId, name: title, dimensions }} />}
      {!details && faces.length > 0 && (
        <div className="mt-4">
          <h3 className="mb-2 text-sm font-semibold">Faces in this photo</h3>
          <PhotoViewerFaceList faces={faces} selectedIds={selectedIds} onToggleFace={onToggleFace} />
        </div>
      )}
      <PhotoViewerNav index={index} total={fileIds.length} onPrevious={() => step(-1)} onNext={() => step(1)} />
    </dialog>
  )
}

function ViewerPreview({ fileId, alt, measure }: { fileId: string; alt: string; measure: (image: HTMLImageElement) => void }) {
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
      {!ready && <Skeleton variant="preview" label="Loading preview…" />}
      {url !== '' && <img src={url} alt={alt} referrerPolicy="no-referrer" className="max-h-[62dvh] max-w-full object-contain" onLoad={event => { measure(event.currentTarget); setReady(true) }} onError={() => setFailed(true)} />}
    </>
  )
}

export default function PeoplePage() {
  const data = usePeopleCollections()
  const actions = usePeopleInteractions(data)
  const action = usePeopleAction(data, actions)
  const { status, nav, allowed } = data
  if (!allowed) return <PeopleUnavailableScreen data={data} busy={action.busy} />
  if (status.status === null) return null
  const controlsBusy = action.busy || data.faces.loading || (data.faceView !== null && data.faces.error) || status.loading
  const visibleViewer = visibleViewerFile(data.viewer.viewerFileId, data.derived.viewerFileIds)
  const onSelectFace = (face: Face) => selectFaceByClick(face, data)
  const isDetail = nav.detailPerson !== null
  return (
    <div className="people-page">
      <PeopleHeader data={data} actions={actions} action={action} controlsBusy={controlsBusy} />
      {!isDetail && <PeopleViewTabs data={data} actions={actions} />}
      <PeopleStatusBanners state={status} allowed={allowed} busy={action.busy} />
      <PeopleHistory status={status.status} />
      <PeopleNotice notice={nav.notice} onDismiss={() => nav.setNotice(null)} />
      {action.toast}
      {isDetail ? (
        <PersonDetail data={data} actions={actions} action={action} controlsBusy={controlsBusy} onSelectFace={onSelectFace} />
      ) : (
        <>
          <ReviewAlbumQuestions data={data} action={action} />
          <PeopleViewContent data={data} interactions={actions} busy={action.busy} controlsBusy={controlsBusy} run={action.run} onSelectFace={onSelectFace} />
        </>
      )}
      {visibleViewer !== null && (
        <PhotoViewer fileIds={data.derived.viewerFileIds} fileId={visibleViewer}
          facesByFile={new Map(data.derived.fileGroups.map((group) => [group.fileId, group.faces]))}
          selectedIds={data.selection.selectedIds} onSelect={data.viewer.setViewerFileId}
          onToggleFace={data.selection.toggleFace} onClose={data.viewer.closePhoto} />
      )}
      <PeopleSaving busy={action.busy} />
    </div>
  )
}

function ReviewAlbumQuestions({ data, action }: { data: PeopleCollections; action: PeopleActionState }) {
  const { nav, status } = data
  if (nav.view !== 'review' || status.status === null) return null
  return <NamedAlbumQuestions questions={status.status.mergeQuestions} revision={status.status.revision}
    busy={action.busy || status.loading || status.error} run={action.run} />
}

export { PEOPLE_PAGE_SIZE }
