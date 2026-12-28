import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { ArrowLeft, Eye, EyeOff, RefreshCw } from 'lucide-react'
import { PageHeader } from '@/components/drive/PageHeader'
import { FetchedFileInfo } from '@/components/drive/FileDetailsDrawer'
import { FileAvailabilityState, useFileAvailability } from '@/components/drive/file-availability'
import { useImageDimensions } from '@/components/drive/use-image-dimensions'
import { Button } from '@/components/ui/button'
import { useToast } from '@/components/ui/toast'
import { SearchField } from '@/components/ui/search-field'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { API_URL, apiFetch } from '@/lib/api'
import { getSessionId, isSessionStorageChange, onSessionChange } from '@/lib/auth'
import { discardPeopleThumbnails } from '@/lib/thumbnail-session'
import { FaceControls } from './controls'
import { PEOPLE_PAGE_SIZE, isPeopleAccessDenied, isStaleError, peopleApi, type Action, type Face, type Person, type Run } from './api'
import { photoViewerTitle, plural, successText, visibleViewerFile } from './people-format'
import { usePeopleCollections, usePeopleInteractions, type PeopleCollections, type PeopleInteractions } from './people-collections'
import { PeopleViewContent } from './people-face-parts'
import { PeopleNotice, PeoplePendingStatus, PeopleSaving, PeopleStatusBanners, PeopleUnavailableScreen } from './people-status-ui'
import { PeopleLiveSummary, PeopleViewButton, PersonPhotos } from './people-view-parts'
import { PhotoViewerFaceList, PhotoViewerHeader, PhotoViewerNav, ReducedPhotoPreview } from './people-viewer-parts'
import { NamedAlbumQuestions } from './named-album-questions'
import { ProfileLabelProvider } from './profile-labels'
import { profileLabel, useProfileLabels } from './profile-label-context'
import { AlbumHeader } from './album-header'
import { AlbumViewer } from './album-viewer'
import { PersonAlbumLoading } from './loading'
import '@/components/drive/folio-drive.css'
import './people.css'

const MAX_PEOPLE_QUERY_LENGTH = 191

type PeopleActionState = { busy: boolean; run: Run }

function actionFailureNotice(error: unknown) {
  if (isStaleError(error)) return { clearSelection: true, text: 'These people changed before your edit could be saved. The lists were refreshed — review and try again.' }
  return { clearSelection: false, text: 'Couldn’t save that change. Nothing was changed — please try again.' }
}

function actionRevision({ type, questionRevision, statusRevision, listRevision }: {
  type: Action['type']; questionRevision: number | undefined; statusRevision: number | null; listRevision: number | null
}) {
  if (questionRevision !== undefined || type === 'separate') {
    return questionRevision === statusRevision ? statusRevision : null
  }
  return listRevision
}

function peopleActionState({ allowed, status, people, faces, faceView }: PeopleCollections) {
  const statusReady = allowed && !status.error && !status.loading
  const currentPage = faceView === null ? people.data : faces.data
  return {
    statusReady,
    statusRevision: statusReady ? status.status?.revision ?? null : null,
    listRevision: currentPage?.revision ?? null,
  }
}

async function savePeopleEdit({ revision, action, signal, data, actions, notify }: {
  revision: number; action: Action; signal: AbortSignal; data: PeopleCollections; actions: PeopleInteractions; notify: (text: string) => void
}) {
  try {
    await peopleApi.postAction({ revision, action, signal })
    if (signal.aborted) return false
    actions.handleActionSuccess(action)
    notify(successText(action))
    return true
  } catch (error) {
    if (signal.aborted) return false
    if (isPeopleAccessDenied(error)) {
      data.status.withdraw()
      return false
    }
    const failure = actionFailureNotice(error)
    if (failure.clearSelection) data.selection.clearSelection()
    data.nav.setNotice({ text: failure.text, error: true })
    actions.refreshAll()
    return false
  }
}

function usePeopleAction(data: PeopleCollections, actions: PeopleInteractions) {
  const { toast, notify } = useToast()
  const [busy, setBusy] = useState(false)
  const write = useRef<AbortController | null>(null)
  useEffect(() => () => write.current?.abort(), [])
  const { statusReady, statusRevision, listRevision } = peopleActionState(data)
  const run: Run = useCallback(async (action, questionRevision) => {
    if (!statusReady || write.current !== null) return false
    const revision = actionRevision({ type: action.type, questionRevision, statusRevision, listRevision })
    if (revision === null) {
      data.nav.setNotice({ text: 'People status has not loaded yet. Refresh and try again.', error: true })
      return false
    }
    const controller = new AbortController()
    write.current = controller
    try {
      setBusy(true)
      data.nav.setNotice(null)
      return await savePeopleEdit({ revision, action, signal: controller.signal, data, actions, notify })
    } finally {
      write.current = null
      setBusy(false)
    }
  }, [actions, data, listRevision, notify, statusReady, statusRevision])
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

function RefreshPeopleButton({ data, actions, action }: {
  data: PeopleCollections; actions: PeopleInteractions; action: PeopleActionState
}) {
  const { nav, status, people, faces } = data
  const spinning = status.loading || people.loading || faces.loading
  return <Button type="button" variant="ghost" size="icon" aria-label="Refresh people" title="Refresh people" disabled={action.busy} loading={spinning} onClick={() => { nav.setNotice(null); actions.refreshAll() }}>
    <RefreshCw size={18} aria-hidden="true" />
  </Button>
}

function PeopleHeaderActions({ data, actions, action, showSearch = false }: {
  data: PeopleCollections; actions: PeopleInteractions; action: PeopleActionState; showSearch?: boolean
}) {
  const { nav } = data
  return <div className="people-header-actions">
    {showSearch && <PeopleSearchField query={nav.query} onChange={nav.updateQuery} />}
    <RefreshPeopleButton data={data} actions={actions} action={action} />
  </div>
}

function PeopleHeader({ data, actions, action }: {
  data: PeopleCollections; actions: PeopleInteractions; action: PeopleActionState
}) {
  const { nav } = data
  const showSearch = nav.detailPersonId === null && nav.view === 'people'
  return (
    <PageHeader title="People" actions={<PeopleHeaderActions data={data} actions={actions} action={action} showSearch={showSearch} />} />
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
  const reviewCount = nav.profileId === undefined ? status.status?.review : status.status?.scopes?.find(scope => scope.profileId === nav.profileId)?.review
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

function ModelGroupingSummary({ data }: { data: PeopleCollections }) {
  const { nav, status } = data
  const scope = status.status?.scopes?.find(item => item.profileId === nav.profileId)
  if (!scope) return null
  const state = scope.disposition === 'archived' ? 'Archived · saved albums remain available' : scope.enabled ? 'Grouping enabled' : 'Grouping paused'
  const counts = [plural(scope.processed, 'processed observation'), plural(scope.pending, 'pending face'), plural(scope.failed, 'failure')]
  return <p role="status" className="mb-3 text-sm text-dim">{state} · {counts.join(' · ')}{!scope.workerAvailable && ' · No compatible worker online'}</p>
}

function PeopleModelFilters({ data, busy }: { data: PeopleCollections; busy: boolean }) {
  const { nav, profiles } = data
  const first = profiles.items.at(0)?.id
  const changeMode = (value: string) => nav.setScope({
    mode: value === 'byProfile' ? 'byProfile' : 'unified',
    profileId: value === 'byProfile' ? nav.profileId ?? first : nav.profileId,
  })
  const unknown = nav.profileId !== undefined && !profiles.items.some(item => item.id === nav.profileId)
  return <div className="my-3 flex flex-wrap items-center gap-3">
    <div className="flex flex-wrap items-center gap-3" role="group" aria-label="Face model filters">
    {nav.view === 'people' && <label className="flex items-center gap-2 text-sm">Group by
      <select className="rounded-md border border-line bg-surface p-2" value={nav.mode} disabled={busy} onChange={event => changeMode(event.target.value)}>
        <option value="unified">All people</option>
        <option value="byProfile" disabled={first === undefined && nav.profileId === undefined}>Per model</option>
      </select>
    </label>}
    <label className="flex items-center gap-2 text-sm">Face model
      <select className="rounded-md border border-line bg-surface p-2" value={nav.profileId ?? ''} disabled={busy}
        onChange={event => nav.setScope({ mode: nav.mode, profileId: event.target.value === '' ? undefined : event.target.value })}>
        {(nav.mode === 'unified' || nav.view !== 'people') && <option value="">All models</option>}
        {unknown && <option value={nav.profileId}>Selected model</option>}
        {profiles.items.map(profile => <option key={profile.id} value={profile.id}>{profileLabel(profile)}</option>)}
      </select>
    </label>
    {profiles.failed && <Button type="button" variant="outline" size="sm" onClick={profiles.retry}>Retry loading models</Button>}
    </div>
    <PeoplePendingStatus status={data.status.status} allowed={data.allowed} />
  </div>
}

function selectedCluster(person: Person, faces: Face[]): Person | null {
  const first = faces.at(0)
  const clusterId = first?.personId
  if (first === undefined || clusterId == null || !person.clusterIds.includes(clusterId)) return null
  if (!faces.every(face => face.personId === clusterId && face.profileId === first.profileId)) return null
  return { ...person, kind: 'cluster', id: clusterId, clusterIds: [clusterId], profileIds: [first.profileId] }
}

function DetailFaceSelection({ data, person, run, busy, controlsBusy }: {
  data: PeopleCollections; person: Person; run: Run; busy: boolean; controlsBusy: boolean
}) {
  const { chosenFaces } = data.derived
  const { faces } = data.faces
  const allSelected = faces.length > 0 && faces.every(face => data.selection.selectedIds.has(face.id))
  const owner = selectedCluster(person, chosenFaces)
  return (
    <div className="folio-selection" aria-label="Face frame selection">
      <label><input type="checkbox" checked={allSelected} disabled={controlsBusy || faces.length === 0}
        ref={node => { if (node) node.indeterminate = !allSelected && chosenFaces.length > 0 }}
        onChange={() => data.selection.setSelectedIds(allSelected ? new Set() : new Set(faces.map(face => face.id)))} /> Select all</label>
      {chosenFaces.length > 0 && <>
        <span aria-live="polite">{chosenFaces.length} selected</span>
        {owner ? <FaceControls compact faces={chosenFaces} person={owner} run={run} busy={controlsBusy} /> :
          <span role="status">Select faces from one model group to make changes.</span>}
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={data.selection.clearSelection}>Clear</Button>
      </>}
    </div>
  )
}

function PersonDetail({ data, actions, action, controlsBusy }: {
  data: PeopleCollections; actions: PeopleInteractions; action: PeopleActionState; controlsBusy: boolean
}) {
  const { nav, faces } = data
  const { run, busy } = action
  const { detailPerson, detailHeadingRef } = nav
  if (detailPerson === null) {
    if (faces.loading) return <PersonAlbumLoading frames={nav.frameMode} />
    if (faces.error) return <div role="alert" className="grid justify-items-center gap-3 py-10 text-center">
      <p className="text-sm text-danger">Couldn’t load this person’s album.</p>
      <Button type="button" variant="outline" size="sm" onClick={faces.refresh}>Try again</Button>
    </div>
    return <p role="status">This album is not available.</p>
  }
  const frameTotal = faces.albumInfo?.frameTotal
  return (
    <section aria-labelledby="people-detail-title">
      <AlbumHeader person={detailPerson} revision={data.faces.data?.revision ?? null} run={run} busy={controlsBusy}
        cover={faces.albumCover}
        headingRef={detailHeadingRef} onBrowse={profileId => nav.setScope({ mode: 'byProfile', profileId })} />
      <div className="people-tabs album-tabs" role="group" aria-label="Album view">
        <button type="button" aria-pressed={!nav.frameMode} onClick={() => nav.setFrameMode(false)}>Media ({detailPerson.photoCount.toLocaleString()})</button>
        <button type="button" aria-pressed={nav.frameMode} onClick={() => nav.setFrameMode(true)}>Face frames{frameTotal !== undefined ? ` (${frameTotal.toLocaleString()})` : ''}</button>
      </div>
      {nav.frameMode && <DetailFaceSelection data={data} person={detailPerson} run={run} busy={busy} controlsBusy={controlsBusy} />}
      <PersonPhotos data={data} person={detailPerson} interactions={actions} busy={controlsBusy} run={run} />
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
  const [selectedProfile, setSelectedProfile] = useState<string | undefined>()
  const profiles = [...new Set(faces.map(face => face.profileId))]
  const profile = profiles.find(id => id === selectedProfile) ?? profiles[0]
  const visibleFaces = faces.filter(face => face.profileId === profile)
  const labelFor = useProfileLabels()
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
      <PhotoViewerHeader title={title} index={index} total={fileIds.length} faceCount={visibleFaces.length} onClose={onClose} />
      <AvailablePhoto key={fileId} fileId={fileId}>
      <div className="flex max-h-[62dvh] items-center justify-center overflow-hidden rounded-xl bg-inset"><ViewerPreview key={fileId} fileId={fileId} alt={title} measure={measureOriginal} /></div>
      <div className="mt-3 flex gap-2" role="group" aria-label="Photo information">
        <Button size="sm" variant="ghost" aria-pressed={!details} onClick={() => setDetails(false)}>People</Button>
        <Button size="sm" variant="ghost" aria-pressed={details} onClick={() => setDetails(true)}>File details</Button>
        <a className="ml-auto self-center text-sm underline" href={`/gallery?photo=${encodeURIComponent(fileId)}`} target="_blank" rel="noopener noreferrer">Open in Gallery</a>
      </div>
      {details && <FetchedFileInfo key={fileId} fileId={fileId} file={{ id: fileId, name: title, dimensions }} />}
      {!details && visibleFaces.length > 0 && (
        <div className="mt-4">
          <h3 className="mb-2 text-sm font-semibold">Faces in this photo</h3>
          {profiles.length > 1 && <label className="mb-2 flex items-center gap-2 text-sm">Face model
            <select className="rounded-md border border-line bg-surface p-2" value={profile} onChange={event => setSelectedProfile(event.target.value)}>
              {profiles.map(id => <option key={id} value={id}>{labelFor(id)}</option>)}
            </select>
          </label>}
          <PhotoViewerFaceList faces={visibleFaces} selectedIds={selectedIds} onToggleFace={onToggleFace} />
        </div>
      )}
      </AvailablePhoto>
      <PhotoViewerNav index={index} total={fileIds.length} onPrevious={() => step(-1)} onNext={() => step(1)} />
    </dialog>
  )
}

function AvailablePhoto({ fileId, children }: { fileId: string; children: ReactNode }) {
  const availability = useFileAvailability(fileId)
  return availability.status === 'available' ? children : <FileAvailabilityState {...availability} />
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

function subscribePeopleSession(change: () => void) {
  const reset = () => { discardPeopleThumbnails(); change() }
  const stop = onSessionChange(reset)
  const storage = (event: StorageEvent) => { if (isSessionStorageChange(event.key)) reset() }
  window.addEventListener('storage', storage)
  return () => { stop(); window.removeEventListener('storage', storage) }
}

export default function PeoplePage() {
  const sessionId = useSyncExternalStore(subscribePeopleSession, getSessionId, () => null)
  return <PeopleWorkspace key={sessionId ?? 'no-session'} />
}

function arePeopleControlsBusy({ faces, faceView, status }: PeopleCollections, saving: boolean) {
  return saving || faces.loading || (faceView !== null && faces.error) || status.loading || status.error
}

function ActivePeoplePhoto({ data }: { data: PeopleCollections }) {
  const { viewer, derived, selection } = data
  const fileId = visibleViewerFile(viewer.viewerFileId, derived.viewerFileIds)
  if (fileId === null) return null
  return <PhotoViewer fileIds={derived.viewerFileIds} fileId={fileId}
    facesByFile={new Map(derived.fileGroups.map(group => [group.fileId, group.faces]))}
    selectedIds={selection.selectedIds} onSelect={viewer.setViewerFileId}
    onToggleFace={selection.toggleFace} onClose={viewer.closePhoto} />
}

function ActiveViewer({ data }: { data: PeopleCollections }) {
  const person = data.nav.detailPerson
  if (data.nav.detailPersonId !== null && person !== null) {
    return <AlbumViewer key={`${person.kind}:${person.id}:${data.nav.profileId ?? ''}`} data={data} person={person} />
  }
  return <ActivePeoplePhoto data={data} />
}

function PersonDetailBar({ data, actions, action }: {
  data: PeopleCollections; actions: PeopleInteractions; action: PeopleActionState
}) {
  return <div className="mb-5 flex items-center justify-between gap-3">
    <nav className="folio-path" aria-label="People path"><button type="button" onClick={actions.backToPeople}><ArrowLeft size={15} aria-hidden="true" /> Back to people</button></nav>
    <div className="mt-[15px]"><RefreshPeopleButton data={data} actions={actions} action={action} /></div>
  </div>
}

function isPersonDetailStarting({ nav, status }: PeopleCollections) {
  return nav.detailPersonId !== null && status.status === null && !status.unavailable && !status.error
}

function PeopleWorkspace() {
  const data = usePeopleCollections()
  const actions = usePeopleInteractions(data)
  const action = usePeopleAction(data, actions)
  const { status, nav, allowed } = data
  if (isPersonDetailStarting(data)) {
    return <div className="people-page">
      <PersonDetailBar data={data} actions={actions} action={action} />
      <PersonAlbumLoading frames={nav.frameMode} />
    </div>
  }
  if (!allowed) return <PeopleUnavailableScreen data={data} busy={action.busy} />
  if (status.status === null) return null
  const controlsBusy = arePeopleControlsBusy(data, action.busy)
  const onSelectFace = (face: Face) => selectFaceByClick(face, data)
  const isDetail = nav.detailPersonId !== null
  return (
    <ProfileLabelProvider profiles={data.profiles.items} onWithdrawal={status.withdraw}>
    <div className="people-page">
      {isDetail ? <PersonDetailBar data={data} actions={actions} action={action} /> :
        <PeopleHeader data={data} actions={actions} action={action} />}
      {!isDetail && <><PeopleViewTabs data={data} actions={actions} /><PeopleModelFilters data={data} busy={action.busy} /></>}
      <ModelGroupingSummary data={data} />
      <PeopleStatusBanners state={status} allowed={allowed} busy={action.busy} showFailures={!isDetail && nav.view === 'people'} />
      <PeopleNotice notice={nav.notice} onDismiss={() => nav.setNotice(null)} />
      {(data.people.stale || data.faces.stale) && <div role="status" className="my-3 text-sm text-dim">People changed while paging. <Button type="button" size="sm" variant="outline" onClick={actions.refreshAll}>Reload from the first page</Button></div>}
      {action.toast}
      {isDetail ? (
        <PersonDetail data={data} actions={actions} action={action} controlsBusy={controlsBusy} />
      ) : (
        <>
          <ReviewAlbumQuestions data={data} action={action} />
          <PeopleViewContent data={data} interactions={actions} busy={action.busy} controlsBusy={controlsBusy} run={action.run} onSelectFace={onSelectFace} />
        </>
      )}
      <ActiveViewer data={data} />
      <PeopleSaving busy={action.busy} />
    </div>
    </ProfileLabelProvider>
  )
}

function ReviewAlbumQuestions({ data, action }: { data: PeopleCollections; action: PeopleActionState }) {
  const { nav, status } = data
  if (nav.view !== 'review' || status.status === null) return null
  const questions = status.status.mergeQuestions.filter(({ first, second }) =>
    first.kind === 'cluster' && second.kind === 'cluster' && first.profileIds[0] === second.profileIds[0] &&
    (nav.profileId === undefined || first.profileIds.includes(nav.profileId)))
  return <NamedAlbumQuestions questions={questions} revision={status.status.revision}
    busy={action.busy || status.loading || status.error} run={action.run} />
}

export { PEOPLE_PAGE_SIZE }
