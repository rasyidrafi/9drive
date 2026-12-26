export function focusSoon(action: () => void) {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => action())
  else setTimeout(action, 0)
}

export function focusRowFrom(event: { currentTarget: HTMLElement }) {
  event.currentTarget.closest<HTMLElement>('.upload-row')?.focus()
}
