import { useEffectEvent, useLayoutEffect, useRef, type ReactNode } from 'react'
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

const MOBILE_BREAKPOINT_PX = 640
const VIEWPORT_MARGIN_PX = 12

// DESIGN: Clamp to the available viewport after measuring the actual translated content.
export function ActionMenu(props: MenuProps) {
  const { label, detail, onClose, children } = props
  const ref = useRef<HTMLDialogElement>(null)
  const closeFromBackdrop = useEffectEvent(onClose)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    element.showModal()
    const place = () => {
      if (window.innerWidth < MOBILE_BREAKPOINT_PX) {
        element.style.inset = 'auto 12px 12px'
        return
      }
      const left = Math.max(VIEWPORT_MARGIN_PX, Math.min(props.x, window.innerWidth - element.offsetWidth - VIEWPORT_MARGIN_PX))
      const top = Math.max(VIEWPORT_MARGIN_PX, Math.min(props.y, window.innerHeight - element.offsetHeight - VIEWPORT_MARGIN_PX))
      element.style.inset = `${top}px auto auto ${left}px`
    }
    place()
    window.addEventListener('resize', place)
    return () => {
      window.removeEventListener('resize', place)
      element.close()
    }
  }, [props.x, props.y])
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    function dismissBackdrop(event: MouseEvent) {
      if (event.target === dialog) closeFromBackdrop()
    }
    dialog.addEventListener('click', dismissBackdrop)
    return () => dialog.removeEventListener('click', dismissBackdrop)
  }, [])
  return (
    <dialog ref={ref} aria-label={label} onCancel={onClose} className="fixed m-0 max-h-[calc(100dvh-24px)] w-[calc(100%-24px)] overflow-y-auto rounded-[14px] border border-line bg-surface p-0 text-ink shadow-[var(--shadow-menu)] backdrop:bg-transparent sm:w-60">
      <div className="p-1.5">
        {detail !== undefined && detail !== '' && <div className="mb-1 border-b border-line px-3 py-2">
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
