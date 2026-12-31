import { Select } from './select'
import type { ComponentProps, ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'

type ToolbarSelectProps = Omit<ComponentProps<'select'>, 'multiple' | 'size' | 'className'> & {
  'aria-label': string
  value: string
  icon?: ReactNode
}

// DESIGN: Keep the native select as the keyboard focus target and popup anchor.
export function ToolbarSelect({ icon, ...props }: ToolbarSelectProps) {
  return (
    <span className="folio-toolbar-select" title={props['aria-label']}>
      <span aria-hidden="true">{icon ?? <>{props.value}<ChevronDown size={16} /></>}</span>
      <Select variant="bare" width="full" {...props} />
    </span>
  )
}
