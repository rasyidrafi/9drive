import { Cpu, Server } from 'lucide-react'
import type { FeatureModelGroups, WorkerEntry } from './settings-ml-feature-model-groups'

export function FeatureModelSummary({ entries, modelCount }: { entries: readonly WorkerEntry[]; modelCount: number }) {
  const online = entries.filter(entry => entry.status === 'Online').length
  return <span className="ai-feature-model-summary flex flex-wrap items-center gap-1.5 text-xs text-dim">
    <span>{modelCount === 0 && entries.length > 0 ? '0 reported models' : `${modelCount} ${modelCount === 1 ? 'model' : 'models'}`}</span>
    <span>{entries.length} {entries.length === 1 ? 'worker' : 'workers'}</span>
    <span className={online > 0 ? 'text-accent' : undefined}>{online} online</span>
  </span>
}

function ModelWorker({ worker, status }: WorkerEntry) {
  return <li className="flex flex-wrap items-center gap-x-2 gap-y-1">
    <Server size={14} aria-hidden="true" className="shrink-0 text-dim" />
    <span className="min-w-0 font-medium text-ink">{worker.name}</span>
    <span className="ai-feature-status ml-auto" data-online={status === 'Online'}>{status}</span>
  </li>
}

function ModelDetails({ modelId, revision, dimension }: { modelId: string; revision: string; dimension: number }) {
  const model = `${modelId} · ${revision}`
  const suffix = ` · ${dimension} dimensions`
  return <p className="flex min-w-0 gap-1 pl-[23px]" title={`${model}${suffix}`}>
    <span className="min-w-0 truncate">{model}</span>
    <span className="shrink-0 whitespace-nowrap">{suffix}</span>
  </p>
}

export function FeatureModelList({ groups, label, emptyMessage }: {
  groups: readonly (FeatureModelGroups['groups'][number] & { details?: { modelId: string; dimension: number } })[]
  label: string
  emptyMessage?: string
}) {
  return <div role="region" aria-label={`${label} models and workers`} tabIndex={0} className="ai-feature-model-scroll rounded-md focus-visible:outline-2 focus-visible:outline-focus">
    <ul className="ai-feature-model-grid grid gap-2">
      {groups.map(({ key, label, revision, details, workers }) => <li key={key} className="min-w-0 rounded-[10px] border border-line bg-surface p-3">
        <div className="flex flex-wrap items-start justify-between gap-1.5">
          <span className="inline-flex min-w-0 items-start gap-2 text-[13px] font-semibold text-ink"><Cpu size={15} aria-hidden="true" className="mt-0.5 shrink-0 text-accent" /><span className="min-w-0">{label}</span></span>
          <span className="rounded-md border border-line px-1.5 py-0.5 text-[11px]">{workers.size === 0 ? emptyMessage === undefined ? 'Unknown' : '0 workers' : `${workers.size} ${workers.size === 1 ? 'worker' : 'workers'}`}</span>
        </div>
        {details ? <ModelDetails {...details} revision={revision} /> : revision !== '' && <p className="pl-[23px]">{revision}</p>}
        {workers.size > 0 ? <ul className="mt-2 grid gap-2 border-t border-line pt-2">
          {Array.from(workers.values(), entry => <ModelWorker key={entry.worker.id} {...entry} />)}
        </ul> : <p className="mt-2 border-t border-line pt-2">{emptyMessage ?? 'Worker availability unknown.'}</p>}
      </li>)}
    </ul>
  </div>
}
