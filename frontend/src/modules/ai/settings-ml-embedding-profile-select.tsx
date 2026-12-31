import { useId, useRef, useState, type KeyboardEvent } from 'react'
import { Check } from 'lucide-react'
import { SelectTrigger } from '@/components/ui/select'
import type { AiProfile } from './machine-learning'

type ProfileOption = {
  profile: AiProfile
  count: number | null
}

function RegisteredWorkers({ count }: Pick<ProfileOption, 'count'>) {
  let label = 'Worker status unknown'
  if (count === 0) label = 'No workers'
  else if (count === 1) label = '1 worker registered'
  else if (count !== null) label = `${count} workers registered`
  return <span className="flex flex-wrap items-center justify-end gap-1 text-right">
    <span className={`rounded-[5px] border border-line px-1.5 py-0.5 text-[11px] ${(count ?? 0) > 0 ? 'text-ink' : 'text-dim'}`}>{label}</span>
  </span>
}

const placeholder = 'Choose a profile…'
const optionStyle = 'grid w-full grid-cols-[minmax(0,1fr)_minmax(0,auto)_14px] items-center gap-2 rounded-md px-2.5 py-2 text-left hover:bg-inset focus-visible:-outline-offset-2'

type SelectProps = {
  options: readonly ProfileOption[]
  selectedId: string | null
  blockedLabel: string | null
  disabled: boolean
  onSelect: (id: string | null) => void
  note: string
  warning?: string
}

function ProfileOptionButton({ profile, count, selected, onChoose, onKeyDown }: ProfileOption & {
  selected: boolean
  onChoose: () => void
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void
}) {
  const analysisOnly = profile.task === 'face.analysis' && profile.peoplePolicy === null
  return <button type="button" aria-pressed={selected} title={`${profile.label} · ${profile.modelRevision}`} className={`${optionStyle} ${selected ? 'bg-selected' : ''}`}
    onClick={onChoose} onKeyDown={onKeyDown}>
    <span className="min-w-0">
      <span className="folio-dropdown-value">{profile.label}</span>
      <span className="folio-dropdown-value text-[11px] font-normal text-dim">{profile.modelRevision}</span>
      {analysisOnly && <span className="block text-[11px] font-normal text-dim">Analysis only</span>}
    </span>
    <RegisteredWorkers count={count} />
    {selected && <Check size={14} className="text-accent" aria-hidden="true" />}
  </button>
}

export function ProfileSelect({ options, selectedId, blockedLabel, disabled, onSelect, note, warning }: SelectProps) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const expanded = !disabled && open
  const selected = options.find(option => option.profile.id === selectedId)?.profile
  const value = selected ? `${selected.label} · ${selected.modelRevision}` : blockedLabel !== null ? `${blockedLabel} (blocked)` : placeholder

  function close() {
    setOpen(false)
    trigger.current?.focus()
  }

  function choose(id: string | null) {
    close()
    if (id !== selectedId) onSelect(id)
  }

  function dismiss(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== 'Escape' || !expanded) return
    event.stopPropagation()
    close()
  }

  const descriptionId = `${id}-description`
  return <div className="ai-model-picker">
    <div className="ai-profile-picker-copy">
      <span id={`${id}-label`}>Default profile</span>
      <p id={descriptionId} className="ai-profile-picker-note" role={warning === undefined ? undefined : 'alert'}>{warning ?? note}</p>
    </div>
    <div className="ai-profile-picker-control relative min-w-0" onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
    }}>
      <SelectTrigger ref={trigger} variant="sm" width="full" disabled={disabled} className="ai-embedding-profile-trigger"
        value={value} valueId={`${id}-value`} aria-labelledby={`${id}-label ${id}-value`} aria-describedby={descriptionId}
        aria-expanded={expanded} aria-controls={`${id}-options`} onClick={() => setOpen(!open)} onKeyDown={dismiss} />
      <ul id={`${id}-options`} aria-labelledby={`${id}-label`} hidden={!expanded} className="absolute inset-x-0 top-full z-10 mt-1.5 max-h-72 overflow-y-auto rounded-[14px] border border-line bg-surface p-1.5 shadow-[var(--shadow-menu)]">
        <li><button type="button" aria-pressed={selectedId === null} className={`${optionStyle} ${selectedId === null ? 'bg-selected' : ''}`}
          onClick={() => choose(null)} onKeyDown={dismiss}>
          <span className="col-span-2">{placeholder}</span>{selectedId === null && <Check size={14} className="text-accent" aria-hidden="true" />}
        </button></li>
        {options.map(option => <li key={option.profile.id}>
          <ProfileOptionButton {...option} selected={selectedId === option.profile.id} onChoose={() => choose(option.profile.id)} onKeyDown={dismiss} />
        </li>)}
      </ul>
    </div>
  </div>
}
