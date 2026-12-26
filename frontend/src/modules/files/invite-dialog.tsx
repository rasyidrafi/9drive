import type { FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'

type InviteDialogProps = {
  open: boolean
  targetLabel: string
  email: string
  role: string
  message: string
  inviting: boolean
  onEmailChange: (value: string) => void
  onRoleChange: (value: string) => void
  onClose: () => void
  onSubmit: (event: FormEvent) => void
}

export function InviteMemberDialog({ open, targetLabel, email, role, message, inviting, onEmailChange, onRoleChange, onClose, onSubmit }: InviteDialogProps) {
  return (
    <Dialog open={open} title="Invite Member" description={`Share ${targetLabel} with a team member.`} onClose={onClose}>
      <form onSubmit={onSubmit} className="grid gap-4">
        <label className="grid gap-2 text-sm font-semibold">
          Email Address
          <Input type="email" value={email} onChange={(event) => onEmailChange(event.target.value)} placeholder="member@example.com" required />
        </label>
        <label className="grid gap-2 text-sm font-semibold">
          Role
          <select className="h-11 rounded-xl border border-slate-200 px-3 text-sm" value={role}
            onChange={(event) => onRoleChange(event.target.value)}>
            <option value="viewer">Can view</option>
            <option value="editor">Can edit</option>
          </select>
        </label>
        {message !== '' ? <p className="rounded-xl bg-blue-50 p-3 text-sm font-semibold text-blue-700">{message}</p> : null}
        <div className="flex justify-end gap-3 pt-2">
          <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
          <Button disabled={inviting}>{inviting ? 'Sending...' : 'Send Invite'}</Button>
        </div>
      </form>
    </Dialog>
  )
}
