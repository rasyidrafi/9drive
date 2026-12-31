import { Select } from '@/components/ui/select'
import { ArrowDown, ArrowUp } from 'lucide-react'
import { orderedWorkers, profilesFor, type ProfileWorker, type WorkerChoice } from '@/components/drive/compression-profiles'
import { Button } from '@/components/ui/button'

export function WorkerPreferences({ workers, preferences, onChange, disabled }: {
  workers: ProfileWorker[]; preferences?: WorkerChoice[]; onChange: (value: WorkerChoice[]) => void; disabled: boolean
}) {
  const rows = orderedWorkers(workers, preferences)
  const choices = rows.map(row => row.choice)
  function move(index: number, delta: number) {
    const next = [...choices]
    const [choice] = next.splice(index, 1)
    next.splice(index + delta, 0, choice)
    onChange(next)
  }
  return (
    <fieldset disabled={disabled} className="compression-worker-preferences grid gap-3">
      <legend className="font-semibold">Compression profiles & priority</legend>
      <p className="storage-meta">{rows.length ? 'Workers are tried in order. Busy or offline workers are skipped. Profiles apply to videos only.' : 'Register a compression worker to choose a profile.'}</p>
      {rows.map(({ worker, choice }, index) => {
        const profiles = profilesFor(worker)
        const selected = profiles.find(item => item.id === choice.profileId)
        return (
          <div key={worker.id} className="compression-worker-choice">
            <div className="min-w-0">
              <div className="font-medium break-words">{index + 1}. {worker.name} <span className="storage-meta">{worker.paused ? 'Paused' : worker.online ? 'Online' : 'Offline'}</span></div>
              <p className="storage-meta">{selected?.description ?? 'Profile unavailable. Choose another profile.'}</p>
            </div>
            <Select variant="sm" width="normal" aria-label={`Compression profile for ${worker.name}`} value={choice.profileId} onChange={event => onChange(choices.map(item => item === choice ? { ...item, profileId: event.target.value } : item))}>
              {!selected && <option value={choice.profileId} disabled>Unavailable</option>}
              {profiles.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
            </Select>
            {rows.length > 1 && <div className="flex gap-1">
              <Button type="button" variant="outline" size="sm" aria-label={`Move ${worker.name} up`} disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp size={15} /></Button>
              <Button type="button" variant="outline" size="sm" aria-label={`Move ${worker.name} down`} disabled={index === rows.length - 1} onClick={() => move(index, 1)}><ArrowDown size={15} /></Button>
            </div>}
          </div>
        )
      })}
    </fieldset>
  )
}
