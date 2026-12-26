import { useEffectEvent, useId, useLayoutEffect, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

type DialogProps = {
  open: boolean
  busy?: boolean
  title: string
  description?: string
  children: ReactNode
  onClose: () => void
  className?: string
}

function selectRename(field: HTMLInputElement) {
  const dot = field.value.lastIndexOf('.')
  const keepExtension = field.dataset.rename === 'file' && dot > 0 && dot < field.value.length - 1
  field.setSelectionRange(0, keepExtension ? dot : field.value.length)
}

function focusFirstField(dialog: HTMLDialogElement) {
  const fields = dialog.querySelectorAll<HTMLElement>('input, textarea, select')
  for (const field of fields) {
    if (field.tabIndex < 0 || field.matches(':disabled, [readonly], .sr-only')) continue
    if (field.matches('[type="hidden"], [type="button"], [type="submit"], [type="reset"], [type="image"]')) continue
    if (field.closest('[hidden], [inert], [aria-hidden="true"]')) continue
    field.focus()
    if (dialog.ownerDocument.activeElement !== field) continue
    if (field.hasAttribute('data-rename') && field instanceof window.HTMLInputElement) selectRename(field)
    return
  }
}

// DESIGN: Keep the native modal for browser-managed focus containment and restoration.
export function Dialog({ open, busy = false, title, description, children, onClose, className }: DialogProps) {
  const id = useId()
  const ref = useRef<HTMLDialogElement>(null)
  const closeFromBackdrop = useEffectEvent(() => { if (!busy) onClose() })
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!open || !dialog) return
    dialog.showModal()
    focusFirstField(dialog)
    return () => dialog.close()
  }, [open])
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    const dismissBackdrop = (event: MouseEvent) => {
      if (event.target !== dialog) return
      const rect = dialog.getBoundingClientRect()
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closeFromBackdrop()
    }
    dialog.addEventListener('click', dismissBackdrop)
    return () => dialog.removeEventListener('click', dismissBackdrop)
  }, [open])

  if (!open) return null
  const hasDescription = (description ?? '') !== ''
  return (
    <dialog
      ref={ref}
      className={cn('m-auto max-h-[calc(100dvh-2rem)] w-[92%] max-w-md overflow-y-auto rounded-[14px] border border-line bg-surface p-5 text-ink shadow-[var(--shadow-menu)] backdrop:bg-black/40', className)}
      aria-labelledby={`${id}-title`}
      aria-describedby={hasDescription ? `${id}-description` : undefined}
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose() }}
    >
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 break-words">
          <h2 id={`${id}-title`} className="text-xl font-semibold tracking-tight">{title}</h2>
          {hasDescription && <p id={`${id}-description`} className="mt-1 text-sm text-dim">{description}</p>}
        </div>
        <Button type="button" className="shrink-0" variant="ghost" size="icon" aria-label="Close dialog" disabled={busy} onClick={onClose}><X size={18} /></Button>
      </div>
      <div className="mt-5">{children}</div>
      <span className="sr-only" role="status">{busy ? 'Working…' : ''}</span>
    </dialog>
  )
}
