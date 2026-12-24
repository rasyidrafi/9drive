import { useId, useLayoutEffect, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

type DialogProps = {
  open: boolean
  title: string
  description?: string
  children: ReactNode
  onClose: () => void
  className?: string
}

/** A controlled native modal: focus containment, Escape and focus restoration are browser-managed. */
export function Dialog({ open, title, description, children, onClose, className }: DialogProps) {
  const id = useId()
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!open || !dialog) return
    dialog.showModal()
    // Native dialogs focus the close button before the form is interactive.
    const rename = dialog.querySelector<HTMLInputElement>('input[data-rename]')
    if (rename) {
      rename.focus()
      const dot = rename.value.lastIndexOf('.')
      const keepExtension = rename.dataset.rename === 'file' && dot > 0 && dot < rename.value.length - 1
      rename.setSelectionRange(0, keepExtension ? dot : rename.value.length)
    }
    return () => dialog.close()
  }, [open])

  if (!open) return null
  return (
    <dialog
      ref={ref}
      className={cn('m-auto max-h-[calc(100dvh-2rem)] w-[92%] max-w-md overflow-y-auto rounded-[14px] border border-line bg-surface p-5 text-ink shadow-[var(--shadow-menu)] backdrop:bg-black/40', className)}
      aria-labelledby={`${id}-title`}
      aria-describedby={description ? `${id}-description` : undefined}
      onCancel={(event) => { event.preventDefault(); onClose() }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return
        const rect = event.currentTarget.getBoundingClientRect()
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) onClose()
      }}
    >
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 break-words">
          <h2 id={`${id}-title`} className="text-xl font-semibold tracking-tight">{title}</h2>
          {description && <p id={`${id}-description`} className="mt-1 text-sm text-dim">{description}</p>}
        </div>
        <Button type="button" className="shrink-0" variant="ghost" size="icon" aria-label="Close dialog" onClick={onClose}><X size={18} /></Button>
      </div>
      <div className="mt-5">{children}</div>
    </dialog>
  )
}
