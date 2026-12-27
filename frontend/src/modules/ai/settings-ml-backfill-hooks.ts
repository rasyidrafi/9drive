import { useEffect, useState, useSyncExternalStore } from 'react'
import type { AiPolicy, AiProfile, Builtins, ImageWorker } from './machine-learning'
import {
  emptyBackfillConsents, resolveBackfillView, resolveQueuedTarget,
  type BackfillConsents, type BackfillProgress, type BackfillRunner, type BackfillTrial,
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
  const [selection, setSelection] = useState('')
  const [consents, setConsents] = useState<BackfillConsents>(emptyBackfillConsents)
  const [trial, setTrial] = useState<BackfillTrial>(null)
  const view = resolveBackfillView({ workers, policy, profiles, builtins, unavailable, selection, progress, consents })
  const [previousSignature, setPreviousSignature] = useState(view.signature)

  if (previousSignature !== view.signature) {
    setPreviousSignature(view.signature)
    setConsents(emptyBackfillConsents)
    setTrial(null)
  }

  function clearConsents() { setConsents(emptyBackfillConsents) }
  function changeSelection(value: string) { setSelection(value); clearConsents() }
  function setConsent(kind: keyof BackfillConsents, value: boolean) {
    setConsents(previous => ({ ...previous, [kind]: value }))
  }
  function startTrial(kind: 'image' | 'video') { clearConsents(); setTrial(kind) }
  function queue() {
    if (!view.current || !view.canRun || !view.confirmed) return
    const target = resolveQueuedTarget({ current: view.current, consents, videoEnabled: view.videoEnabled })
    clearConsents()
    void runner.run(progress.target ?? target, view.confirmed).then(onFinished)
  }
  return { progress, view, selection, consents, trial, setTrial, clearConsents, changeSelection, setConsent, startTrial, queue }
}

export function useBackfillOpen({ hash, phase }: { hash: string; phase: BackfillProgress['phase'] }) {
  const [open, setOpen] = useState(hash === '#ml-queue')
  const [previous, setPrevious] = useState({ hash, phase })
  if (previous.hash !== hash || previous.phase !== phase) {
    const reveal = (hash === '#ml-queue' && previous.hash !== hash)
      || (phase !== 'idle' && previous.phase !== phase)
    if (reveal) setOpen(true)
    setPrevious({ hash, phase })
  }
  useEffect(() => {
    if (hash === '#ml-queue') document.getElementById('ml-backfill-title')?.focus()
  }, [hash])
  return { open, toggle: () => setOpen(value => !value) }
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
