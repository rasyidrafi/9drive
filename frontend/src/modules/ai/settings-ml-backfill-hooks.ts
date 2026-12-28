import { useEffect, useState, useSyncExternalStore } from 'react'
import type { AiPolicy, AiProfile, Builtins, ImageWorker } from './machine-learning'
import {
  emptyBackfillConsents, resolveBackfillView, resolveQueuedTarget,
  type BackfillRunner,
} from './settings-ml-backfill-model'

export function useBackfillForm({ runner, workers, policy, profiles, builtins, unavailable, onFinished }: {
  runner: BackfillRunner
  workers: ImageWorker[]
  policy: AiPolicy | null
  profiles: readonly AiProfile[]
  builtins: Builtins
  unavailable: boolean
  onFinished: () => void
}) {
  const progress = useSyncExternalStore(runner.subscribe, runner.getSnapshot, runner.getSnapshot)
  const [selection, setSelection] = useState('image.classification')
  const view = resolveBackfillView({ workers, policy, profiles, builtins, unavailable, selection, progress, consents: emptyBackfillConsents })

  function queue(includeVideos: boolean) {
    if (!view.current || !view.canRun || view.inProgress || progress.phase === 'complete' || (includeVideos && !view.videoEnabled) || (view.includesVideos && !includeVideos)) return
    const consents = { consent: true, faceConsent: view.face, videoConsent: includeVideos }
    const target = resolveQueuedTarget({ current: view.current, consents, videoEnabled: view.videoEnabled })
    void runner.run(progress.target ?? target, true).then(onFinished)
  }
  return { progress, view, changeSelection: setSelection, queue }
}

export function useBackfillFocus(hash: string, ready: boolean) {
  useEffect(() => {
    if (ready && hash === '#ml-queue') document.getElementById('ml-backfill-title')?.focus()
  }, [hash, ready])
}

export function useBackfillLifecycle({ runner, inProgress, needsPause }: {
  runner: BackfillRunner
  inProgress: boolean
  needsPause: boolean
}) {
  useEffect(() => {
    window.addEventListener('pagehide', runner.pause)
    return () => { window.removeEventListener('pagehide', runner.pause); runner.cancel() }
  }, [runner])
  useEffect(() => {
    if (inProgress && needsPause) runner.pause()
  }, [inProgress, runner, needsPause])
}
