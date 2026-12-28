import { SettingsSectionTitle } from '@/components/ui/settings-section-header'
import { processingFactEntries, readOptionalTimestamp, readPlainRecord, readUniqueStrings, type ProcessingFact } from './processing-workers'
import { ProcessingFactList } from './processing-workers-list'
import { CompressionJobTime } from './compression-job-presentation'

const families = ['media', 'compression', 'ai'] as const
const familyLabel = { media: 'Thumbnails', compression: 'Compression', ai: 'AI inference' }

type Member = { id: string; name: string; family: string; online: boolean; slots: number; capabilities: string[]; heartbeatAt: string | null; resources: ProcessingFact[] }

function capabilities(state: Record<string, unknown>) {
  const grants = Array.isArray(state.grants) ? state.grants : []
  const tasks = grants.map((item: unknown) => {
    const grant = readPlainRecord(item)
    return grant ? [grant.task, grant.modelId].filter(Boolean).join(' · ') : item
  })
  return readUniqueStrings([...tasks, ...readUniqueStrings(state.advertisedTasks), ...readUniqueStrings(state.formats)])
}

function members(value: unknown, builtin = false): Member[] {
  const row = readPlainRecord(value)
  if (!row) return []
  const id = builtin ? 'builtin' : row.id
  const name = builtin ? 'Built-in' : row.name
  if (typeof name !== 'string' || typeof id !== 'string') return []
  return families.flatMap((family) => {
    const raw: unknown = Object.getOwnPropertyDescriptor(row, family)?.value
    const state = readPlainRecord(raw)
    if (!state) return []
    return [{ id: `${family}:${id}`, name, family: familyLabel[family], online: state.online === true,
      slots: typeof state.concurrency === 'number' ? state.concurrency : 0, capabilities: capabilities(state),
      heartbeatAt: readOptionalTimestamp(state.heartbeatAt), resources: processingFactEntries(readPlainRecord(state.resources)) }]
  })
}

export function workerFleet(value: unknown): Member[] {
  const source = readPlainRecord(value)
  if (!source || !Array.isArray(source.workers)) return []
  return [...members(source.builtin, true), ...source.workers.flatMap((row: unknown) => members(row))]
}

export function WorkerFleet({ workers }: { workers: Member[] }) {
  if (!workers.length) return null
  return (
    <section className="settings-processing-section storage-stack" aria-label="Thumbnail, compression and AI workers">
      <SettingsSectionTitle>Thumbnail, compression and AI workers</SettingsSectionTitle>
      {workers.map((worker) => (
        <div className="storage-row" key={worker.id}>
          <div>
            <p className="font-semibold">{worker.name} · {worker.family}</p>
            <p className="storage-meta">Capacity {worker.slots} · {worker.capabilities.join(', ') || 'No capabilities reported'}</p>
            <p className="storage-meta">Heartbeat <CompressionJobTime value={worker.heartbeatAt} fallback="Never" /></p>
            <details><summary>Resources</summary><ProcessingFactList title="Resources" facts={worker.resources} empty="No resources reported." /></details>
          </div>
          <span className="settings-processing-badge">{worker.online ? 'Online' : 'Offline'}</span>
        </div>
      ))}
    </section>
  )
}
