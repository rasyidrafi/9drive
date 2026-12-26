import type { FormEvent, ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'

type RenameFileDialogProps = {
  open: boolean
  pending: boolean
  fileName: string | undefined
  value: string
  onChange: (value: string) => void
  onClose: () => void
  onSubmit: (event: FormEvent) => void
  alert: ReactNode
}

export function RenameFileDialog({ open, pending, fileName, value, onChange, onClose, onSubmit, alert }: RenameFileDialogProps) {
  return (
    <Dialog open={open} title="Rename file" description={fileName}
      onClose={() => { if (!pending) onClose() }}>
      <form onSubmit={onSubmit} className="grid gap-4">
        <label className="grid gap-2 text-sm font-semibold">
          File name
          <Input data-rename="file" value={value} onChange={(event) => onChange(event.target.value)} required maxLength={255} />
        </label>
        {alert}
        <div className="flex justify-end gap-3">
          <Button type="button" variant="outline" disabled={pending} onClick={onClose}>Cancel</Button>
          <Button disabled={pending}>Rename</Button>
        </div>
      </form>
    </Dialog>
  )
}
