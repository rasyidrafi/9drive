import { useLayoutEffect, useRef, type ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

type MenuProps = {
  x: number
  y: number
  label: string
  detail?: string
  onClose: () => void
  children: ReactNode
}

/** Clamp to the available viewport after measuring the actual translated content. */
export function ActionMenu({ x, y, label, detail, onClose, children }: MenuProps) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const element = ref.current!
    element.showModal()
    function place() {
      if (window.innerWidth < 640) {
        element.style.inset = 'auto 12px 12px'
        return
      }
      const left = Math.max(12, Math.min(x, window.innerWidth - element.offsetWidth - 12))
      const top = Math.max(12, Math.min(y, window.innerHeight - element.offsetHeight - 12))
      element.style.inset = `${top}px auto auto ${left}px`
    }
    place()
    window.addEventListener('resize', place)
    return () => {
      window.removeEventListener('resize', place)
      element.close()
    }
  }, [x, y])
  return (
    <dialog ref={ref} aria-label={label} onCancel={onClose} onClick={(event) => {
      if (event.target === event.currentTarget) onClose()
    }} className="fixed m-0 max-h-[calc(100dvh-24px)] w-[calc(100%-24px)] overflow-y-auto rounded-[14px] border border-line bg-surface p-0 text-ink shadow-[var(--shadow-menu)] backdrop:bg-transparent sm:w-60">
      <div className="p-1.5">
        {detail && <div className="mb-1 border-b border-line px-3 py-2">
          <p className="truncate font-semibold" title={label}>{label}</p>
          <p className="truncate text-xs text-dim">{detail}</p>
        </div>}
        {children}
      </div>
    </dialog>
  )
}

export function MenuItem({ icon: Icon, label, onClick, danger, disabled, iconFilled }: {
  icon: LucideIcon
  label: string
  onClick: () => void
  danger?: boolean
  disabled?: boolean
  iconFilled?: boolean
}) {
  return <button type="button" disabled={disabled} onClick={onClick} className={cn('disabled:opacity-50 flex min-h-10 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm font-medium hover:bg-inset focus-visible:-outline-offset-2', danger && 'text-danger hover:bg-danger/10')}>
    <Icon size={16} aria-hidden="true" fill={iconFilled ? 'currentColor' : 'none'} />{label}
  </button>
}
