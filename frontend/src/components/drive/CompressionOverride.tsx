import { orderedWorkers, profilesFor, type WorkerChoice } from './compression-profiles'
import { compressionMediaHint, type CompressionPolicy, type CompressionTarget } from './compression'

function availableChoices(policy: CompressionPolicy, target: CompressionTarget) {
  const kind = target.kind === 'file' ? compressionMediaHint(target) ?? undefined : undefined
  const rows = orderedWorkers(policy.workers ?? [], policy.preferences).filter(({ worker }) =>
    !worker.paused && worker.tasks.length > 0 && (kind === undefined || worker.tasks.includes(`${kind}.compress`)))
  return { rows, kind }
}

export function CompressionOverride({ policy, target, value, onChange, pending }: {
  policy: CompressionPolicy; target: CompressionTarget; value?: WorkerChoice; pending: boolean
  onChange: (choice?: WorkerChoice) => void
}) {
  const { rows, kind } = availableChoices(policy, target)
  if (!rows.length) return null
  const selected = rows.find(row => row.worker.id === value?.workerId)
  const profiles = selected && kind !== 'image' ? profilesFor(selected.worker) : []
  function choose(id: string) {
    const row = rows.find(item => item.worker.id === id)
    if (!row) return onChange()
    const available = profilesFor(row.worker).some(item => item.id === row.choice.profileId)
    onChange({ workerId: id, profileId: available && kind !== 'image' ? row.choice.profileId : 'default' })
  }
  return (
    <fieldset className="grid min-w-0 gap-2" disabled={pending}>
      <label className="grid gap-1 text-sm">Compression worker
        <select className="min-h-[38px] w-full rounded-lg border border-line bg-surface px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus" value={value?.workerId ?? ''} onChange={event => choose(event.target.value)}>
          <option value="">Use settings priority</option>
          {rows.map(({ worker }) => <option key={worker.id} value={worker.id}>{worker.name}{worker.online ? '' : ' (offline)'}</option>)}
        </select>
      </label>
      {value && profiles.length > 0 && <>
        <label className="grid gap-1 text-sm">Compression profile
          <select className="min-h-[38px] w-full rounded-lg border border-line bg-surface px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus" value={value.profileId} onChange={event => onChange({ ...value, profileId: event.target.value })}>
            {profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.title}</option>)}
          </select>
        </label>
        <p className="text-xs text-dim">{profiles.find(item => item.id === value.profileId)?.description}</p>
      </>}
      {selected && <p className="text-xs text-dim">Only this request will wait for the selected worker. The worker verifies the file contents.</p>}
    </fieldset>
  )
}
