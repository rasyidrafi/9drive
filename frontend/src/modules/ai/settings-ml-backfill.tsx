import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { SettingsSectionHeader } from '@/components/ui/settings-section-header'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/toast'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { describeGrant, faceDisclosure, isModelAgnosticTask, type AiPolicy, type AiProfile, type Builtins, type ImageWorker, type Task } from './machine-learning'
import { taskName } from './task-names'
import type { BackfillRunner, BackfillView } from './settings-ml-backfill-model'
import { useBackfillFocus, useBackfillForm, useBackfillLifecycle } from './settings-ml-backfill-hooks'
import { animationNotice, videoNotice } from './settings-ml-notices'
import { TryFile } from './settings-ml-try-file'

type BackfillForm = ReturnType<typeof useBackfillForm>

const PHASE_TEXT = {
  running: 'Queueing in batches…', pausing: 'Pausing after the current batch…',
  paused: 'Queueing paused.', complete: 'Library scan complete.', failed: 'Library scan stopped.',
} as const

function TaskDetails({ view }: { view: BackfillView }) {
  const { selected } = view
  if (!selected) return null
  if (isModelAgnosticTask(selected.task)) {
    return selected.detail !== undefined ? <p className="storage-meta">{selected.detail}</p> : null
  }
  return <div>
    <p className="font-medium">Default profile</p>
    <p className="storage-meta">{view.defaultProfile?.label ?? 'Choose and save a default profile in Settings.'}</p>
  </div>
}

function TaskSelect({ form, unavailable }: { form: BackfillForm; unavailable: boolean }) {
  const { view } = form
  const task = view.selected?.task
  const disabled = unavailable || view.progress.target !== null
  return <>
    <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
      <label className="storage-field">Task
        <select value={task ?? ''} disabled={disabled} onChange={event => form.changeSelection(event.target.value)}>
          <option value="">Choose a task</option>
          {[...new Set(view.choices.map(choice => choice.task))].map((task: Task) => <option key={task} value={task}>{taskName(task)}</option>)}
        </select>
      </label>
      {view.selected && <p className="ai-feature-status sm:self-end sm:pb-2" data-online={view.selected.counts.online > 0} role="status">{view.selected.counts.online} online</p>}
    </div>
    <TaskDetails view={view} />
    {!view.sameTarget && <p role="alert">The original profile or worker is no longer available for this run. Restore it or clear scan progress to start a new run.</p>}
  </>
}

function canQueue(view: BackfillView, videos: boolean) {
  return view.canRun && (!videos || view.videoEnabled)
}

function QueueLibraryDialog({ form, onClose }: { form: BackfillForm; onClose: () => void }) {
  const { view } = form
  const [videos, setVideos] = useState(view.includesVideos)
  if (!view.target) return null
  return <Dialog open title={view.progress.target ? 'Resume queueing' : 'Queue library'} onClose={onClose}>
    <div className="storage-stack">
      <p>Run <strong>{describeGrant(view.target.grant)}</strong> on eligible images in your library. Existing results won’t be replaced.</p>
      <p className="storage-meta">Workers receive private previews, never originals. {animationNotice}</p>
      {view.face && <p className="storage-meta">{faceDisclosure}</p>}
      {view.selected?.badge.startsWith('Cloud') && <p className="storage-meta">{view.selected.detail}</p>}
      {view.videoEnabled && view.progress.target === null && <label className="storage-check items-start">
        <input type="checkbox" checked={videos} onChange={event => setVideos(event.target.checked)} />
        <span>Include eligible videos.<span className="storage-meta block">{videoNotice}</span></span>
      </label>}
      {view.includesVideos && <p className="storage-meta">This run includes eligible videos. {videoNotice}</p>}
      <div className="storage-actions storage-actions--end">
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button disabled={!canQueue(view, videos)} onClick={() => { form.queue(videos); onClose() }}>Confirm and queue</Button>
      </div>
    </div>
  </Dialog>
}

function QueueButtons({ view, runner, openLibrary, openFile }: {
  view: BackfillView; runner: BackfillRunner; openLibrary: () => void; openFile: () => void
}) {
  return <div className="storage-actions storage-actions--end">
      {view.progress.target === null && <Button variant="outline" disabled={!view.canRun} onClick={openFile}>Queue one file</Button>}
      {view.inProgress
        ? <Button variant="outline" loading={view.progress.phase === 'pausing'} onClick={runner.pause}>Pause queueing</Button>
        : view.progress.phase !== 'complete' && <Button disabled={!canQueue(view, view.includesVideos)} onClick={openLibrary}>{view.progress.target ? 'Resume queueing' : 'Queue library'}</Button>}
      {view.progress.target !== null && !view.inProgress && <Button variant="ghost" onClick={runner.reset}>Clear scan progress</Button>}
    </div>
}

function BackfillActions({ form, runner, active, onFinished }: { form: BackfillForm; runner: BackfillRunner; active: boolean; onFinished: () => void }) {
  const { view } = form
  const [dialog, setDialog] = useState<'queue' | 'file' | null>(null)
  const [trial, setTrial] = useState<'image' | 'video' | null>(null)
  const { toast, notify } = useToast()
  const close = () => setDialog(null)
  return <>
    {toast}
    <QueueButtons view={view} runner={runner} openLibrary={() => setDialog('queue')}
      openFile={() => { if (view.videoEnabled) setDialog('file'); else setTrial('image') }} />
    {active && <>
    {dialog === 'queue' && <QueueLibraryDialog form={form} onClose={close} />}
    {dialog === 'file' && view.videoEnabled && <Dialog open title="Queue one file" onClose={close}>
      <div className="storage-actions"><Button variant="outline" onClick={() => { close(); setTrial('image') }}>Choose image</Button>
        <Button variant="outline" onClick={() => { close(); setTrial('video') }}>Choose video</Button></div>
    </Dialog>}
    {trial !== null && view.current !== undefined && (trial === 'image' || view.videoEnabled) && <TryFile key={trial}
      video={trial === 'video'} target={view.current} onClose={() => setTrial(null)} onFinished={queued => {
        if (queued) { notify(`One ${trial} queued. Refresh jobs to check its status.`); setTrial(null) }
        onFinished()
      }} />}
    </>}
  </>
}

function BackfillProgressNotice({ progress }: { progress: BackfillView['progress'] }) {
  return <>
    {progress.phase !== 'idle' && <p className="storage-meta" role="status">
      {PHASE_TEXT[progress.phase]}{' '}
      {progress.queued.toLocaleString()} {progress.queued === 1 ? 'job' : 'jobs'} added in {progress.batches.toLocaleString()} confirmed {progress.batches === 1 ? 'batch' : 'batches'}.{progress.skipped > 0 && ` ${progress.skipped} skipped.`}{progress.failed > 0 && ` ${progress.failed} failed.`}
    </p>}
    {progress.phase === 'failed' && <StorageNotice feedback={{ text: 'Could not confirm the next batch. Resume queueing to retry it without duplicating existing jobs.', error: true }} />}
    {progress.phase !== 'idle' && <p className="storage-meta">Pausing or leaving Settings stops future batches only. Leaving clears scan progress.</p>}
  </>
}

function BackfillHeader() {
  return <header>
    <SettingsSectionHeader id="ml-backfill-title" title="Existing library" tabIndex={-1} />
    <p className="storage-meta">Fill in missing results without replacing existing ones.</p>
  </header>
}

export function LibraryBackfillLoading() {
  return <div className="storage-stack" aria-labelledby="ml-backfill-title">
    <BackfillHeader />
    <LoadingRegion label="Loading library tasks…" className="storage-stack">
      <div className="grid min-w-0 gap-[5px] font-bold"><span>Task</span><Bone h={40} /></div>
      <div className="storage-actions storage-actions--end"><Bone w={125} h={40} /><Bone w={120} h={40} /></div>
    </LoadingRegion>
  </div>
}

export function LibraryBackfill({ workers, runner, unavailable, onFinished, policy, profiles, builtins, hash, active }: {
  policy: AiPolicy | null
  profiles: readonly AiProfile[]
  builtins: Builtins
  workers: ImageWorker[]
  runner: BackfillRunner
  unavailable: boolean
  onFinished: () => void
  hash: string
  active: boolean
}) {
  const form = useBackfillForm({ runner, workers, policy, profiles, builtins, unavailable, onFinished })
  useBackfillFocus(hash, active)
  useBackfillLifecycle({ runner, inProgress: form.view.inProgress, needsPause: form.view.needsPause })
  return <div id="ml-queue" className="storage-stack" aria-labelledby="ml-backfill-title">
    <BackfillHeader />
    <div id="ml-backfill-content" className="storage-stack">
      <TaskSelect form={form} unavailable={unavailable} />
      <BackfillActions key={JSON.stringify([active, form.view.signature])} form={form} runner={runner} active={active} onFinished={onFinished} />
    </div>
    <BackfillProgressNotice progress={form.progress} />
  </div>
}
