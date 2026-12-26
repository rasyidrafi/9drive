import { useEffect, useLayoutEffect, useRef } from 'react'

function isSelectAllKey(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return false
  return (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a'
}

export function useSelectAll(enabled: boolean, selectAll: () => void) {
  useEffect(() => {
    if (!enabled) return
    function handleKey(event: KeyboardEvent) {
      if (!isSelectAllKey(event)) return
      if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"]')) return
      if (event.target instanceof Element && event.target.closest(
        'input:not([type=checkbox]), textarea, select, [contenteditable]:not([contenteditable=false]), [role=textbox], [role=combobox]',
      )) return
      event.preventDefault()
      if (!event.repeat) selectAll()
    }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [enabled, selectAll])
}

export function shifted(event: { nativeEvent: Event }) {
  return 'shiftKey' in event.nativeEvent && event.nativeEvent.shiftKey === true
}

export function useSelectionRange(selected: ReadonlySet<string>, orderedIds: () => string[]) {
  const anchor = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (!selected.size) anchor.current = null
  }, [selected.size])

  return (id: string, shift: boolean) => {
    if (shift && anchor.current !== null && selected.has(anchor.current)) {
      const ids = orderedIds()
      const start = ids.indexOf(anchor.current)
      const end = ids.indexOf(id)
      if (start >= 0 && end >= 0) return ids.slice(Math.min(start, end), Math.max(start, end) + 1)
    }
    anchor.current = id
    return null
  }
}
