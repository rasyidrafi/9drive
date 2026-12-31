import { Select } from '@/components/ui/select'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { SettingsSectionHeader } from '@/components/ui/settings-section-header'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { describeGrant, faceDisclosure, isModelAgnosticTask, type AiPolicy, type AiProfile, type ImageWorker, type Task } from './machine-learning'
import { taskName } from './task-names'
import type { BackfillRunner, BackfillView } from './settings-ml-backfill-model'
import { useBackfillFocus, useBackfillForm, useBackfillLifecycle } from './settings-ml-backfill-hooks'
import { animationNotice, videoNotice } from './settings-ml-notices'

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
    {view.selected && <p className="ai-feature-status" data-online={view.selected.counts.online > 0} role="status">{view.selected.counts.online} online</p>}
    <div className="w-56 max-w-full">
      <label className="storage-field">
        <span className="sr-only">Task</span>
        <Select variant="sm" width="full" value={task ?? ''} disabled={disabled} onChange={event => form.changeSelection(event.target.value)}>
          <option value="">Choose a task</option>
          {[...new Set(view.choices.map(choice => choice.task))].map((task: Task) => <option key={task} value={task}>{taskName(task)}</option>)}
        </Select>
      </label>
    </div>
  </>
}

function canQueue(view: BackfillView, videos: boolean) {
  return view.canRun && (!videos || view.videoEnabled)
}

function QueueLibraryDialog({ form, onClose }: { form: BackfillForm; onClose: () => void }) {
  const { view } = form
  const [videos, setVideos] = useState(view.includesVideos)
  if (!view.target) return null
  return <Dialog open title={view.progress.target ? 'Resume queueing' : 'Generate missing'} onClose={onClose}>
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

function BackfillButtons({ view, runner, openLibrary }: {
  view: BackfillView; runner: BackfillRunner; openLibrary: () => void
}) {
  return <>
    {view.inProgress
      ? <Button variant="outline" loading={view.progress.phase === 'pausing'} onClick={runner.pause}>Pause queueing</Button>
      : view.progress.phase !== 'complete' && <Button disabled={!canQueue(view, view.includesVideos)} onClick={openLibrary}>{view.progress.target ? 'Resume queueing' : 'Generate missing'}</Button>}
    {view.progress.target !== null && !view.inProgress && <Button variant="ghost" onClick={runner.reset}>Clear scan progress</Button>}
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
  return <div className="min-w-0">
    <SettingsSectionHeader id="ml-backfill-title" title="Existing library" tabIndex={-1} />
    <p className="storage-meta">Fill in missing results without replacing existing ones.</p>
  </div>
}

export function LibraryBackfillLoading() {
  return <div id="ml-queue" className="storage-stack" aria-labelledby="ml-backfill-title">
    <LoadingRegion label="Loading library tasks…" className="storage-stack">
      <div className="storage-row">
        <BackfillHeader />
        <div className="storage-actions"><Bone w={224} h={40} /><Bone w={140} h={40} /></div>
      </div>
    </LoadingRegion>
  </div>
}

export function LibraryBackfill({ workers, runner, unavailable, onFinished, policy, profiles, hash, active }: {
  policy: AiPolicy | null
  profiles: readonly AiProfile[]
  workers: ImageWorker[]
  runner: BackfillRunner
  unavailable: boolean
  onFinished: () => void
  hash: string
  active: boolean
}) {
  const form = useBackfillForm({ runner, workers, policy, profiles, unavailable, onFinished })
  const [queueOpen, setQueueOpen] = useState(false)
  useBackfillFocus(hash, active)
  useBackfillLifecycle({ runner, inProgress: form.view.inProgress, needsPause: form.view.needsPause })
  return <div id="ml-queue" className="storage-stack" aria-labelledby="ml-backfill-title">
    <div id="ml-backfill-content" className="storage-stack">
      <div className="storage-row">
        <BackfillHeader />
        <div className="storage-actions">
          <TaskSelect form={form} unavailable={unavailable} />
          <BackfillButtons view={form.view} runner={runner} openLibrary={() => setQueueOpen(true)} />
        </div>
      </div>
      <TaskDetails view={form.view} />
      {!form.view.sameTarget && <p role="alert">The original profile or worker is no longer available for this run. Restore it or clear scan progress to start a new run.</p>}
    </div>
    <BackfillProgressNotice progress={form.progress} />
    {active && queueOpen && <QueueLibraryDialog key={form.view.signature} form={form} onClose={() => setQueueOpen(false)} />}
  </div>
}
