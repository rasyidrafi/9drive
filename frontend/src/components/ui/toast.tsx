import { useEffect, useState } from 'react'
import { CircleCheck, CircleAlert, X } from 'lucide-react'

const ERROR_TOAST_DURATION_MS = 5000
const STATUS_TOAST_DURATION_MS = 3000

export function Toast({ message, error, dismiss }: { message: string; error?: boolean; dismiss?: () => void }) {
  const Icon = error ? CircleAlert : CircleCheck
  return (
    <div className="fixed inset-x-0 bottom-[max(20px,env(safe-area-inset-bottom))] z-[100] mx-auto flex w-fit max-w-[92vw] items-center gap-2.5 rounded-xl border border-line bg-surface px-4 py-3 text-sm font-medium text-ink shadow-[var(--shadow-menu)]">
      <Icon size={18} aria-hidden="true" className={error ? 'shrink-0 text-danger' : 'shrink-0 text-accent'} />
      <span role={error ? 'alert' : 'status'}>{message}</span>
      {dismiss && <button type="button" aria-label="Dismiss notification" onClick={dismiss} className="-my-1.5 -mr-2 rounded-md p-1.5 text-dim hover:bg-inset"><X size={16} /></button>}
    </div>
  )
}

export function useToast(initialMessage = '') {
  const [notice, setNotice] = useState<{ message: string; error: boolean } | null>(
    initialMessage ? { message: initialMessage, error: false } : null,
  )
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), notice.error ? ERROR_TOAST_DURATION_MS : STATUS_TOAST_DURATION_MS)
    return () => window.clearTimeout(timer)
  }, [notice])
  return {
    notify: (message: string, error = false) => setNotice({ message, error }),
    toast: notice && <Toast {...notice} dismiss={() => setNotice(null)} />,
  }
}
