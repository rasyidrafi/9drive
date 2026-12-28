import { SettingsSectionTitle } from '@/components/ui/settings-section-header'
import { useState } from 'react'
import { Image as ImageIcon, Layers, Scan, ScanFace, ScanText, Tags } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { CompactEmptyState } from '@/components/ui/empty-state'
import { Skeleton } from '@/components/ui/skeleton'
import type { Feedback } from '@/modules/storage/storage-feedback'
import { StorageNotice } from '@/modules/storage/storage-ui'
import {
  taskNames, type Builtins, type CloudConfigInput,
} from './machine-learning'
import { CloudDecisionPanel } from './settings-ml-cloud-panel'
import { api } from './settings-ml-api'
import type { Snapshot } from './settings-ml-snapshot'

const CLASSIFICATION_TASK = 'image.classification'
const builtinTaskOrder = [CLASSIFICATION_TASK, 'image.embedding', 'image.object_detection', 'image.ocr', 'image.caption', 'face.analysis'] as const
const compactSelect = 'rounded-[9px] border border-line bg-surface text-ink px-2 h-9 text-[13px] font-medium max-w-full'

function builtinTaskLabel(task: string): string {
  switch (task) {
    case CLASSIFICATION_TASK: return 'Image classification'
    case 'image.ocr': return 'Text recognition (OCR)'
    case 'image.caption': return 'Image caption'
    case 'image.object_detection': return 'Object detection'
    case 'image.embedding': return 'Image embedding'
    case 'face.analysis': return 'Face analysis'
    default: return Object.hasOwn(taskNames, task) ? taskNames[task as keyof typeof taskNames] : task
  }
}

function builtinTaskIcon(task: string) {
  switch (task) {
    case CLASSIFICATION_TASK: return Tags
    case 'image.ocr': return ScanText
    case 'image.caption': return ImageIcon
    case 'image.object_detection': return Scan
    case 'image.embedding': return Layers
    case 'face.analysis': return ScanFace
    default: return Tags
  }
}

function BuiltinWorkerRow({ worker, disabled, onToggle }: {
  worker: Builtins['local'][number]
  disabled: boolean
  onToggle: () => void
}) {
  const labelText = builtinTaskLabel(worker.task)
  const Icon = builtinTaskIcon(worker.task)
  const model = [worker.modelId, worker.modelRevision].filter(value => value !== '').join(' @ ')
  const modelText = worker.modelName !== '' ? worker.modelName : model !== '' ? model : 'Built-in model'
  return <label className="policy-row ai-task-row border-b border-line cursor-pointer">
    <Icon size={17} aria-hidden="true" className="text-accent shrink-0" />
    <span className="min-w-0 font-medium">{labelText}<span className="block text-xs mt-0.5 font-normal text-dim">{modelText}{!worker.online && ' · Offline'}</span></span>
    <input type="checkbox" role="switch" className="policy-switch" aria-label={labelText} aria-checked={worker.enabled} checked={worker.enabled} disabled={disabled} onChange={onToggle} />
  </label>
}

function BuiltinFilter({ local, taskFilter, onFilter }: {
  local: Builtins['local']
  taskFilter: string
  onFilter: (value: string) => void
}) {
  return <label><span className="sr-only">Filter built-in workers by job type</span><select className={compactSelect} value={taskFilter} onChange={event => onFilter(event.target.value)}>
    <option value="all">All job types</option>
    {[...new Set(local.map(worker => worker.task))].map(task => <option key={task} value={task}>{builtinTaskLabel(task)}</option>)}
  </select></label>
}

function sortedLocal(data: Builtins | null) {
  if (data === null) return []
  return data.local.map((worker, index) => ({ worker, index })).sort((first, second) => {
    const firstRank = builtinTaskOrder.indexOf(first.worker.task as typeof builtinTaskOrder[number])
    const secondRank = builtinTaskOrder.indexOf(second.worker.task as typeof builtinTaskOrder[number])
    const rankDiff = (firstRank === -1 ? Number.MAX_SAFE_INTEGER : firstRank) - (secondRank === -1 ? Number.MAX_SAFE_INTEGER : secondRank)
    return rankDiff !== 0 ? rankDiff : first.index - second.index
  }).map(entry => entry.worker)
}

type BuiltinMutation = { key: string; action: () => Promise<unknown>; success?: string }

function useBuiltinMutation({ reload, onChanged, setBusy, setFeedback, busy }: {
  reload: () => void
  onChanged: () => void
  setBusy: (key: string | null) => void
  setFeedback: (feedback: Feedback | null) => void
  busy: string | null
}) {
  return async function mutate({ key, action, success }: BuiltinMutation) {
    if (busy !== null) return false
    setBusy(key)
    setFeedback(null)
    let ok = false
    try {
      await action()
      ok = true
      if (success !== undefined && success !== '') setFeedback({ text: success })
    } catch {
      setFeedback({ text: 'Could not save this change. Refreshing to check the current settings.', error: true })
    } finally {
      reload()
      onChanged()
      setBusy(null)
    }
    return ok
  }
}

function BuiltinHeader({ data, local, taskFilter, disabled, allLocalEnabled, enabledCount, onFilter, onToggleAll }: {
  data: Builtins
  local: Builtins['local']
  taskFilter: string
  disabled: boolean
  allLocalEnabled: boolean
  enabledCount: number
  onFilter: (value: string) => void
  onToggleAll: () => void
}) {
  return <>
    <div className="flex flex-wrap items-center gap-2">
      <div className="mr-auto"><SettingsSectionTitle id="builtin-workers-title">Built-in workers</SettingsSectionTitle></div>
      <BuiltinFilter local={local} taskFilter={taskFilter} onFilter={onFilter} />
      <Button size="sm" variant="outline" disabled={disabled || data.local.length === 0} onClick={onToggleAll}>{allLocalEnabled ? 'Disable all local' : 'Enable all local'}</Button>
    </div>
    <p className="mt-2 mb-3 text-[13px] text-dim">{enabledCount} of {data.local.length} local workers enabled. Cloud processing is configured separately.</p>
  </>
}

function BuiltinGrid({ data, visibleLocal, taskFilter, loading, disabled, busy, onToggleWorker, saveCloud, deleteCloud }: {
  data: Builtins
  visibleLocal: Builtins['local']
  taskFilter: string
  loading: boolean
  disabled: boolean
  busy: string | null
  onToggleWorker: (worker: Builtins['local'][number]) => void
  saveCloud: (input: CloudConfigInput) => Promise<boolean>
  deleteCloud: () => Promise<boolean>
}) {
  const showClassification = taskFilter === 'all' || taskFilter === CLASSIFICATION_TASK
  const classification = visibleLocal.filter(worker => worker.task === CLASSIFICATION_TASK)
  const otherLocal = visibleLocal.filter(worker => worker.task !== CLASSIFICATION_TASK)
  const models = Array.isArray(data.cloudModels) ? data.cloudModels : []
  return <div aria-busy={loading || busy !== null}>
    <div hidden={!showClassification}>{classification.map(worker => <BuiltinWorkerRow key={worker.workerId} worker={worker} disabled={disabled} onToggle={() => onToggleWorker(worker)} />)}
      <CloudDecisionPanel models={models} cloud={data.cloud} disabled={disabled}
        saving={busy === 'cloud'} deleting={busy === 'cloud-delete'} onSave={saveCloud} onDelete={deleteCloud} />
    </div>
    <div className="ai-builtin-grid">{otherLocal.map(worker => <BuiltinWorkerRow key={worker.workerId} worker={worker} disabled={disabled} onToggle={() => onToggleWorker(worker)} />)}</div>
    {data.local.length === 0 && <div className="border-t border-line pt-3"><CompactEmptyState illustration="workers" title="No built-in workers reported" description="Built-in worker settings are unavailable." /></div>}
  </div>
}

function BuiltinFailure({ data, loading, onRetry }: { data: Builtins | null; loading: boolean; onRetry: () => void }) {
  return <div className="storage-row">
    <StorageNotice feedback={{ text: data !== null ? 'Could not refresh built-in workers. Showing the last known settings — changes are paused until a refresh succeeds.' : 'Could not load built-in workers.', error: true }} />
    <Button type="button" variant="outline" size="sm" loading={loading} onClick={onRetry}>Retry</Button>
  </div>
}

function builtinSummary({ data, taskFilter }: { data: Builtins | null; taskFilter: string }) {
  const local = sortedLocal(data)
  const visibleLocal = taskFilter === 'all' ? local : local.filter(worker => worker.task === taskFilter)
  const enabledCount = data === null ? 0 : data.local.filter(worker => worker.enabled).length
  const allLocalEnabled = data !== null && data.local.length > 0 && enabledCount === data.local.length
  return { local, visibleLocal, enabledCount, allLocalEnabled }
}

function useBuiltinWorkers(snapshot: Snapshot<Builtins>, onChanged: () => void) {
  const { data, loading, failed, reload } = snapshot
  const [busy, setBusy] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [taskFilter, setTaskFilter] = useState('all')
  const disabled = loading || failed || busy !== null
  const summary = builtinSummary({ data, taskFilter })
  const mutate = useBuiltinMutation({ reload, onChanged, setBusy, setFeedback, busy })
  const saveCloud = (input: CloudConfigInput) => mutate({ key: 'cloud', action: () => api.saveCloud(input), success: 'Cloud decision schedule saved.' })
  const deleteCloud = () => mutate({ key: 'cloud-delete', action: () => api.deleteCloud(), success: 'Cloud decision schedule disabled.' })
  const toggleAllLocal = () => { void mutate({ key: 'all', action: () => api.setBuiltin({ enabled: !summary.allLocalEnabled }) }) }
  const toggleWorker = (worker: Builtins['local'][number]) => { void mutate({ key: worker.workerId, action: () => api.setBuiltin({ workerId: worker.workerId, enabled: !worker.enabled }) }) }
  return { data, loading, failed, reload, feedback, taskFilter, setTaskFilter, disabled, busy, ...summary, saveCloud, deleteCloud, toggleAllLocal, toggleWorker }
}

export function BuiltinWorkersSection({ snapshot, onChanged }: {
  onChanged: () => void
  snapshot: Snapshot<Builtins>
}) {
  const state = useBuiltinWorkers(snapshot, onChanged)
  return <section aria-labelledby="builtin-workers-title">
    {state.data !== null && <BuiltinHeader data={state.data} local={state.local} taskFilter={state.taskFilter} disabled={state.disabled}
      allLocalEnabled={state.allLocalEnabled} enabledCount={state.enabledCount} onFilter={state.setTaskFilter} onToggleAll={state.toggleAllLocal} />}
    {state.loading && state.data === null && <Skeleton variant="checks" count={6} label="Loading built-in workers…" />}
    {state.failed && <BuiltinFailure data={state.data} loading={state.loading} onRetry={state.reload} />}
    <StorageNotice feedback={state.feedback} />
    {state.data !== null && <BuiltinGrid data={state.data} visibleLocal={state.visibleLocal} taskFilter={state.taskFilter} loading={state.loading}
      disabled={state.disabled} busy={state.busy} onToggleWorker={state.toggleWorker} saveCloud={state.saveCloud} deleteCloud={state.deleteCloud} />}
  </section>
}
