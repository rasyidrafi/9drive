import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'

type ConfirmDialogProps = {
  open: boolean
  title: string
  description: string
  pending: boolean
  confirmLabel: string
  confirmVariant?: 'danger' | 'default'
  onClose: () => void
  onConfirm: () => void
  alert: ReactNode
}

export function ConfirmActionDialog({ open, title, description, pending, confirmLabel, confirmVariant, onClose, onConfirm, alert }: ConfirmDialogProps) {
  return (
    <Dialog open={open} title={title} description={description}
      onClose={() => { if (!pending) onClose() }}>
      <div className="grid gap-4">
        {alert}
        <div className="flex justify-end gap-3">
          <Button variant="outline" disabled={pending} onClick={onClose}>Cancel</Button>
          <Button variant={confirmVariant ?? 'danger'} disabled={pending} onClick={onConfirm}>{confirmLabel}</Button>
        </div>
      </div>
    </Dialog>
  )
}
