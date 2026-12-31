import type { ComponentProps } from 'react'
import { ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'

type SelectVariant = 'sm' | 'lg'
type SelectWidth = 'fit' | 'normal' | 'full'
type StyledSelect = { variant?: SelectVariant; width?: SelectWidth }

export function Select({ variant = 'lg', width = 'normal', className, ...props }: ComponentProps<'select'> & {
  variant?: SelectVariant | 'bare'
  width?: SelectWidth
}) {
  return <select {...props} className={cn('folio-dropdown', className)} data-variant={variant} data-width={width} />
}

export function SelectSkeleton({ variant = 'lg', width = 'normal' }: StyledSelect) {
  return <span aria-hidden="true" className="folio-dropdown skeleton-bone" data-variant={variant} data-width={width} />
}

export function SelectTrigger({ variant = 'lg', width = 'normal', className, value, valueId, ...props }: Omit<ComponentProps<'button'>, 'children' | 'type'> & StyledSelect & {
  value: string
  valueId?: string
}) {
  return <button title={value} {...props} type="button" className={cn('folio-dropdown folio-dropdown-trigger', className)} data-variant={variant} data-width={width}>
    <span id={valueId} className="folio-dropdown-value">{value}</span>
    <ChevronDown size={15} aria-hidden="true" className="shrink-0 text-dim" />
  </button>
}
