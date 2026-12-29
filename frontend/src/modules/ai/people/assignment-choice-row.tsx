import type { LucideIcon } from 'lucide-react'
import { useId } from 'react'
import { cn } from '@/lib/utils'

type ChoiceSegment = { icon: LucideIcon; shortLabel?: string }
export type AssignmentChoiceOption<T extends string> = readonly [value: T, label: string, segment?: ChoiceSegment]

export type AssignmentChoiceRowProps<T extends string> = {
  legend: string
  options: readonly AssignmentChoiceOption<T>[]
  value: T | null
  onChange: (value: T) => void
  hideLegend?: boolean
}

function AssignmentChoice({ label, segment, group, checked, onChange }: {
  label: string; segment?: ChoiceSegment; group: string; checked: boolean; onChange: () => void
}) {
  const Icon = segment?.icon
  return (
    <label className={cn('flex min-w-0 cursor-pointer items-center has-checked:bg-selected', segment
      ? 'min-h-12 flex-col justify-center gap-1 rounded-[6px] border border-transparent px-0.5 py-1.5 text-center text-xs font-medium text-dim hover:text-ink has-checked:border-line has-checked:font-semibold has-checked:text-ink has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-focus sm:min-h-10 sm:flex-row sm:gap-1.5'
      : 'min-h-10 flex-col gap-1 rounded-[10px] border border-line px-1.5 py-2 text-center text-xs sm:flex-row sm:gap-2 sm:px-2 sm:text-left sm:text-sm')}>
      <input type="radio" name={group} checked={checked} onChange={onChange}
        aria-label={segment?.shortLabel === undefined ? undefined : label} className={segment ? 'sr-only' : 'shrink-0 accent-primary'} />
      {Icon && <Icon aria-hidden="true" size={16} className="shrink-0" />}
      <span className={segment ? 'min-w-0 break-words' : 'w-full min-w-0 break-words [overflow-wrap:anywhere] sm:w-auto sm:flex-1'}>{segment?.shortLabel ?? label}</span>
    </label>
  )
}

export function AssignmentChoiceRow<T extends string>({ legend, options, value, onChange, hideLegend = false }: AssignmentChoiceRowProps<T>) {
  const group = useId()
  const segmented = options.some(([, , segment]) => segment !== undefined)
  return (
    <fieldset className="grid min-w-0 gap-2">
      <legend className={hideLegend ? 'sr-only' : 'mb-1 block text-sm font-semibold'}>{legend}</legend>
      <div className={cn('grid min-w-0', segmented ? 'gap-0.5 rounded-[10px] border border-line bg-inset p-1' : 'gap-1.5')}
        style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}>
        {options.map(([choice, label, segment]) => (
          <AssignmentChoice key={choice} label={label} segment={segment} group={group} checked={value === choice} onChange={() => onChange(choice)} />
        ))}
      </div>
    </fieldset>
  )
}
