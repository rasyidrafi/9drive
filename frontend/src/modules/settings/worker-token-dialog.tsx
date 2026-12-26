import { Check, Copy } from 'lucide-react'
import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { StorageNotice } from '@/modules/storage/storage-ui'

export function WorkerTokenDialog({ worker, tokenInputId, copyState, onCopy, onClose }: {
  worker: { name: string; token: string; detail: ReactNode } | null
  tokenInputId?: string
  copyState: 'idle' | 'copied' | 'error'
  onCopy: () => void
  onClose: () => void
}) {
  return <Dialog open={worker !== null} title="Worker registered"
    description="Copy this one-time token now. It is not stored and cannot be shown again."
    className="storage-dialog" onClose={onClose}>
    {worker && <div className="storage-stack">
      <div className="storage-inset">
        <p className="font-semibold">{worker.name}</p>
        <p className="storage-meta">{worker.detail}</p>
      </div>
      <label className="storage-field" htmlFor={tokenInputId}>Worker token
        <Input id={tokenInputId} readOnly value={worker.token} autoComplete="off" spellCheck={false}
          onFocus={event => event.target.select()} />
      </label>
      <p className="storage-meta">Give this token to the worker over a secure channel. Revoke the worker in this list to invalidate it.</p>
      {copyState === 'error' && <StorageNotice feedback={{ text: 'Could not copy automatically. Select the token and copy it manually.', error: true }} />}
      <div className="storage-actions storage-actions--end">
        <Button type="button" variant="outline" onClick={onCopy}>
          {copyState === 'copied' ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
          {copyState === 'copied' ? 'Copied' : 'Copy token'}
        </Button>
        <Button type="button" onClick={onClose}>Done</Button>
      </div>
    </div>}
  </Dialog>
}
