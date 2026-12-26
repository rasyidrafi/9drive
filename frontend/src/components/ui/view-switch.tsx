import type { LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'

type SwitchOption<T extends string> = { value: T; label: string; icon: LucideIcon }

// DESIGN: Pressed buttons change the current display mode; route changes use navigation links.
export function ViewSwitch<T extends string>({ label, options, value, onChange }: {
  label: string
  options: readonly SwitchOption<T>[]
  value: T
  onChange: (value: T) => void
}) {
  return (
    <div className="folio-switch" role="group" aria-label={label}>
      {options.map(({ value: id, icon: Icon, label: name }) => (
        <Button key={id} type="button" variant="ghost" size="icon" title={name} aria-label={name}
          aria-pressed={id === value} onClick={() => onChange(id)}><Icon size={16} /></Button>
      ))}
    </div>
  )
}
