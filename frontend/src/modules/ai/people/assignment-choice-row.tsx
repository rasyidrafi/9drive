import { useId } from 'react'

export type AssignmentChoiceRowProps<T extends string> = {
  legend: string
  options: readonly (readonly [T, string])[]
  value: T | null
  onChange: (value: T) => void
  hideLegend?: boolean
}

export function AssignmentChoiceRow<T extends string>({ legend, options, value, onChange, hideLegend = false }: AssignmentChoiceRowProps<T>) {
  const group = useId()
  return (
    <fieldset className="grid min-w-0 gap-2">
      <legend className={hideLegend ? 'sr-only' : 'mb-1 block text-sm font-semibold'}>{legend}</legend>
      <div className="grid min-w-0 gap-1.5" style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}>
        {options.map(([choice, label]) => (
          <label key={choice} className="flex min-h-10 min-w-0 cursor-pointer flex-col items-center gap-1 rounded-[10px] border border-line px-1.5 py-2 text-center text-xs has-checked:bg-selected sm:flex-row sm:items-center sm:gap-2 sm:px-2 sm:text-left sm:text-sm">
            <input type="radio" name={group} checked={value === choice} onChange={() => onChange(choice)} className="shrink-0 accent-primary" />
            <span className="w-full min-w-0 break-words [overflow-wrap:anywhere] sm:w-auto sm:flex-1">{label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}
