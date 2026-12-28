import { ChevronDown } from 'lucide-react'
import { useId, useState, type ReactNode } from 'react'
import { Bone } from '@/components/ui/skeleton'

const rowClass = 'policy-row policy-row-flat'

export function SettingsToggleRow({ icon, title, description, switchDescription, checked, disabled, onChange, warning, children }: {
  icon: ReactNode
  title: string
  description: string
  switchDescription?: string
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
  warning?: string
  children: ReactNode
}) {
  const id = useId()
  const [expanded, setExpanded] = useState(false)
  return <div>
    <div className={rowClass}>
      <button type="button" className="group col-span-2 flex min-w-0 cursor-pointer items-center gap-[inherit] text-left hover:text-accent"
        aria-labelledby={`${id}-title ${id}-details-label`} aria-expanded={expanded} aria-controls={`${id}-details`}
        onClick={() => setExpanded(value => !value)}>
        <span className="shrink-0 text-accent" aria-hidden="true">{icon}</span>
        <span className="min-w-0 flex-1">
          <span id={`${id}-title`} className="block font-medium">{title}</span>
          <span id={`${id}-description`} className="storage-meta block" data-warning={warning !== undefined ? true : undefined}>{warning ?? description}</span>
        </span>
        <span id={`${id}-details-label`} className="sr-only">details</span>
        <ChevronDown size={14} aria-hidden="true" className="shrink-0 -rotate-90 text-dim group-aria-expanded:rotate-0" />
      </button>
      <input type="checkbox" role="switch" className="policy-switch shrink-0" aria-labelledby={`${id}-title`}
        aria-describedby={switchDescription !== undefined ? `${id}-switch-description` : `${id}-description`} aria-checked={checked} checked={checked}
        disabled={disabled} onChange={event => onChange(event.target.checked)} />
    </div>
    {switchDescription !== undefined && <p id={`${id}-switch-description`} className="sr-only">{switchDescription}</p>}
    <div id={`${id}-details`} className="mb-2 ml-[30px] max-[490px]:ml-[26px]" hidden={!expanded}>
      {expanded && children}
    </div>
  </div>
}

export function SettingsToggleRowSkeleton() {
  return <div className={rowClass}>
    <Bone w={18} h={18} />
    <div className="flex min-w-0 items-center justify-between gap-2">
      <div className="grid min-w-0 flex-1 gap-1"><Bone w={100} h={16} /><Bone w="min(90%, 16rem)" h={13} /></div>
      <Bone w={14} h={14} />
    </div>
    <Bone w={38} h={22} className="rounded-full" />
  </div>
}
