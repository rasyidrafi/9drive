import { useRef } from 'react'
import { Search, X } from 'lucide-react'
import './search-field.css'

type Props = {
  name?: string
  label: string
  placeholder: string
  clearLabel: string
  value: string
  onChange: (value: string) => void
  shortcut?: string
  maxLength?: number
}

export function SearchField({ name, label, placeholder, clearLabel, value, onChange, shortcut, maxLength }: Props) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <Search size={17} strokeWidth={1.8} aria-hidden="true" />
      <input ref={input} className="search-field-input" name={name} type="search" value={value} maxLength={maxLength}
        placeholder={placeholder} aria-label={label} aria-keyshortcuts={shortcut}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || !value || event.nativeEvent.isComposing) return
          event.preventDefault()
          event.stopPropagation()
          onChange('')
        }}
      />
      {value ? (
        <button type="button" className="search-field-clear" aria-label={clearLabel}
          onClick={() => { onChange(''); input.current?.focus() }}>
          <X size={17} strokeWidth={1.8} aria-hidden="true" />
        </button>
      ) : (shortcut ?? '') !== '' && <kbd aria-hidden="true">{shortcut}</kbd>}
    </>
  )
}
