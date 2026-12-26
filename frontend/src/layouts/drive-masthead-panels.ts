import { useEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router'

type Panel = 'account' | 'filters' | null

function isSearchShortcut(event: KeyboardEvent) {
  if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return false
  const { target } = event
  if (!(target instanceof Element)) return true
  return (
    target.closest('input, textarea, select, dialog, [role="dialog"]') === null &&
    !(target instanceof HTMLElement && target.isContentEditable)
  )
}

export function useMastheadPanels() {
  const location = useLocation()
  const [panel, setPanel] = useState<Panel>(null)
  const accountRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLFormElement>(null)

  useEffect(() => {
    setPanel(null)
  }, [location])
  useEffect(() => {
    const container = panel === 'account' ? accountRef : searchRef
    function dismiss(event: Event) {
      if (panel && event.target instanceof Node && !container.current?.contains(event.target))
        setPanel(null)
    }
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented) return
      if (event.key === 'Escape' && panel && !isDialogTarget(event.target)) {
        container.current?.querySelector<HTMLButtonElement>('button[aria-expanded]')?.focus()
        setPanel(null)
      }
      if (!isSearchShortcut(event)) return
      event.preventDefault()
      setPanel(null)
      searchRef.current?.querySelector('input')?.focus()
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
      window.removeEventListener('keydown', onKey)
    }
  }, [panel])
  return { searchKey: location.key, panel, setPanel, accountRef, searchRef }
}

function isDialogTarget(target: EventTarget | null) {
  return target instanceof Element && target.closest('dialog, [role="dialog"]') !== null
}
