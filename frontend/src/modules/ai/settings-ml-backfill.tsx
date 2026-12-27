import { Button } from '@/components/ui/button'
import { useToast } from '@/components/ui/toast'
import { StorageNotice } from '@/modules/storage/storage-ui'
import {
  describeGrant, faceDisclosure, isModelAgnosticTask,
  type AiPolicy, type AiProfile, type Builtins, type ImageWorker,
} from './machine-learning'
import type { BackfillRunner, BackfillView } from './settings-ml-backfill-model'
import { useBackfillForm, useBackfillLifecycle, useBackfillOpen } from './settings-ml-backfill-hooks'
import { animationNotice, videoNotice } from './settings-ml-notices'
import { TryFile } from './settings-ml-try-file'

type BackfillForm = ReturnType<typeof useBackfillForm>

const nativeBadges = typeof CSS !== 'undefined' && CSS.supports('appearance: base-select') && CSS.supports('selector(::picker(select))')
const PHASE_TEXT = {
  running: 'Queueing in batches…', pausing: 'Pausing after the current batch…',
  paused: 'Queueing paused.', complete: 'Library scan complete.', failed: 'Library scan stopped.',
} as const

function TaskChoiceOptions({ choices }: { choices: BackfillView['choices'] }) {
  return <>
    <option value="">Choose a task</option>
    {choices.map(choice => <option key={choice.id} value={choice.id} disabled={choice.target === undefined}
      data-worker-badge={choice.badge} aria-label={`${choice.label} — ${choice.badge}`}>{nativeBadges ? choice.label : `${choice.label} — ${choice.badge}`}</option>)}
  </>
}

function TaskSelect({ form, unavailable }: { form: BackfillForm; unavailable: boolean }) {
  const { view } = form
  return <>
    <label className="storage-field">Image task
      <select className="ml-run-select" value={form.selection} disabled={unavailable || view.progress.target !== null} onChange={event => form.changeSelection(event.target.value)}>
        <TaskChoiceOptions choices={view.choices} />
      </select>
    </label>
    {view.selected !== undefined && <p className="storage-meta" role="status">{view.selected.badge}{view.selected.detail !== undefined && view.selected.detail !== '' ? ` · ${view.selected.detail}` : ''}</p>}
    {!view.sameTarget && <p role="alert">The original profile or worker is unavailable. Resume when it returns, or clear progress to choose a different target.</p>}
    {view.choices.some(choice => choice.target === undefined && !isModelAgnosticTask(choice.task)) && <p className="storage-meta">Image embedding and face analysis need an approved, available profile and an online worker with the exact model and revision.</p>}
  </>
}

function TrialButtons({ form, onFinished }: { form: BackfillForm; onFinished: () => void }) {
  const { view } = form
  const { toast, notify } = useToast()
  function finishTrial(queued: boolean) {
    if (queued && form.trial !== null) {
      notify(`One ${form.trial} queued. Refresh jobs to check its status.`)
      form.setTrial(null)
    }
    onFinished()
  }
  return <>
    {toast}
    {view.progress.target === null && <div className="storage-actions">
      <Button type="button" variant="outline" disabled={!view.canRun} onClick={() => form.startTrial('image')}>Try one image</Button>
      {view.videoEnabled && <Button type="button" variant="outline" disabled={!view.canRun} onClick={() => form.startTrial('video')}>Try one video</Button>}
    </div>}
    {form.trial !== null && view.current !== undefined && (form.trial === 'image' || view.videoEnabled) && <TryFile key={form.trial} video={form.trial === 'video'} target={view.current} onClose={() => form.setTrial(null)} onFinished={finishTrial} />}
  </>
}

function BackfillConsentFields({ form }: { form: BackfillForm }) {
  const { view, consents } = form
  if (view.target === undefined || view.progress.phase === 'complete' || view.inProgress) return null
  return <>
    <label className="storage-check items-start">
      <input type="checkbox" checked={consents.consent && view.canRun} disabled={!view.canRun} aria-describedby="ml-backfill-scope" onChange={event => form.setConsent('consent', event.target.checked)} />
      <span>I allow {describeGrant(view.target.grant)} on previews of all eligible images in my library.</span>
    </label>
    {view.face && <label className="storage-check">
      <input type="checkbox" disabled={!view.canRun} checked={consents.faceConsent && view.canRun} onChange={event => form.setConsent('faceConsent', event.target.checked)} />
      I consent to biometric processing for the entire library. {faceDisclosure}
    </label>}
    {view.videoEnabled && (view.progress.target === null || view.includesVideos) && <label className="storage-check">
      <input type="checkbox" disabled={!view.canRun} checked={consents.videoConsent} onChange={event => form.setConsent('videoConsent', event.target.checked)} />
      I also allow face analysis on all eligible videos in my library. {videoNotice}
    </label>}
  </>
}

function QueueControls({ form, runner }: { form: BackfillForm; runner: BackfillRunner }) {
  const { view } = form
  if (view.target === undefined) return null
  return <div className="storage-actions">
    {view.inProgress
      ? <Button type="button" variant="outline" disabled={view.progress.phase === 'pausing'} onClick={runner.pause}>{view.progress.phase === 'pausing' ? 'Pausing…' : 'Pause queueing'}</Button>
      : view.progress.phase !== 'complete' && <Button type="button" onClick={form.queue} disabled={!view.canRun || !view.confirmed}>{view.progress.target !== null ? 'Resume queueing' : 'Queue my library'}</Button>}
    {view.progress.target !== null && !view.inProgress && <Button type="button" variant="ghost" onClick={() => { form.clearConsents(); runner.reset() }}>Clear scan progress</Button>}
  </div>
}

function BackfillProgressNotice({ progress, target }: { progress: BackfillView['progress']; target: BackfillView['target'] }) {
  return <>
    {progress.phase !== 'idle' && <p className="storage-meta" role="status">
      {PHASE_TEXT[progress.phase]}{' '}
      {progress.queued.toLocaleString()} {progress.queued === 1 ? 'job' : 'jobs'} added in {progress.batches.toLocaleString()} confirmed {progress.batches === 1 ? 'batch' : 'batches'}.{progress.skipped > 0 && ` ${progress.skipped} skipped.`}{progress.failed > 0 && ` ${progress.failed} failed.`}
    </p>}
    {progress.phase === 'failed' && <StorageNotice feedback={{ text: 'Could not confirm the next batch. Resume queueing to retry it without duplicating existing jobs.', error: true }} />}
    {target !== undefined && <p className="storage-meta">Pausing or leaving Settings stops future batches only. Leaving clears scan progress.</p>}
  </>
}

function BackfillContent({ form, runner, unavailable, onFinished }: { form: BackfillForm; runner: BackfillRunner; unavailable: boolean; onFinished: () => void }) {
  const { view } = form
  return <div className="storage-stack">
    {view.target !== undefined && <p className="storage-meta" id="ml-backfill-scope">Workers receive private previews, never originals. {animationNotice}</p>}
    <TaskSelect form={form} unavailable={unavailable} />
    <TrialButtons form={form} onFinished={onFinished} />
    <BackfillConsentFields form={form} />
    <QueueControls form={form} runner={runner} />
  </div>
}

export function LibraryBackfill({ workers, runner, unavailable, onFinished, policy, profiles, builtins, hash }: {
  policy: AiPolicy | null
  profiles: readonly AiProfile[]
  builtins: Builtins
  workers: ImageWorker[]
  runner: BackfillRunner
  unavailable: boolean
  onFinished: () => void
  hash: string
}) {
  const form = useBackfillForm({ runner, workers, policy, profiles, builtins, unavailable, onFinished })
  const { open, toggle } = useBackfillOpen({ hash, phase: form.progress.phase })
  useBackfillLifecycle({ runner, inProgress: form.view.inProgress, needsPause: form.view.needsPause })
  return <div id="ml-queue" className="storage-stack" aria-labelledby="ml-backfill-title">
    <div className="storage-row">
      <div><h4 id="ml-backfill-title" tabIndex={-1} className="font-semibold">Existing library</h4><p className="storage-meta">Queue missing results without replacing existing ones. Running another profile uses additional processing and storage.</p></div>
      <Button type="button" size="sm" variant="outline" aria-expanded={open} aria-controls="ml-backfill-content" onClick={toggle}>Run tasks</Button>
    </div>
    <div id="ml-backfill-content" hidden={!open}>
      <BackfillContent form={form} runner={runner} unavailable={unavailable} onFinished={onFinished} />
    </div>
    <BackfillProgressNotice progress={form.progress} target={form.view.target} />
  </div>
}
