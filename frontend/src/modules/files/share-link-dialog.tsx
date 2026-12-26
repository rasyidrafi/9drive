import { CheckCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Toast } from '@/components/ui/toast'
import type { providerLabel } from './mapping'

type ShareSnapshot = {
  file: { id: string; name: string; accountProvider?: string }
  url: string
  pending: boolean
  error: string
  copied: boolean
  publicUrl: string
  makingPublic: boolean
}

type ShareDialogProps = {
  sharing: ShareSnapshot | null
  onClose: () => void
  onCopy: (sharing: ShareSnapshot) => void
  onMakePublic: (sharing: ShareSnapshot) => void
  googleProvider: ReturnType<typeof providerLabel>
}

function ShareLinkField({ sharing }: { sharing: ShareSnapshot }) {
  return (
    <label>
      <span className="text-xs font-bold text-slate-500 block mb-1">9Drive Public Share Link (No GDrive login required)</span>
      <Input value={sharing.url} readOnly />
    </label>
  )
}

function ShareActions({ sharing, onClose, onCopy }: {
  sharing: ShareSnapshot | null
  onClose: () => void
  onCopy: (sharing: ShareSnapshot) => void
}) {
  return (
    <div className="flex justify-end gap-3">
      <Button variant="outline" disabled={sharing?.makingPublic === true} onClick={onClose}>Close</Button>
      {sharing !== null && sharing.url !== '' ? (
        <Button onClick={() => onCopy(sharing)}>
          {sharing.copied ? <CheckCircle className="h-4 w-4" /> : null}
          {sharing.copied ? 'Copied!' : 'Copy Link'}
        </Button>
      ) : null}
    </div>
  )
}

function PublicLinkPanel({ sharing, onMakePublic }: {
  sharing: ShareSnapshot
  onMakePublic: (sharing: ShareSnapshot) => void
}) {
  return (
    <div className="mt-4 pt-4 border-t border-slate-100 dark:border-slate-800 grid gap-3">
      <div>
        <p className="text-xs font-bold text-slate-500 block mb-1">Google Drive Direct Link (Public Access)</p>
        <p className="text-xs text-slate-500 mb-2">Allow anyone with this Google Drive link to view the file.</p>
      </div>
      {sharing.publicUrl !== '' ? (
        <div className="grid gap-2">
          <Input value={sharing.publicUrl} aria-label="Google Drive direct link" readOnly />
          <p className="rounded-xl bg-inset p-3 text-sm text-ink">Google Drive public link generated.</p>
        </div>
      ) : (
        <Button
          variant="outline"
          disabled={sharing.makingPublic}
          onClick={() => onMakePublic(sharing)}
          className="w-full text-blue-700 bg-blue-50 border-blue-200 hover:bg-blue-100 dark:text-blue-400 dark:bg-blue-950/30 dark:border-blue-900/50"
        >
          {sharing.makingPublic ? 'Making Public...' : 'Make Public (View Only) & Copy GDrive Link'}
        </Button>
      )}
    </div>
  )
}

function ShareBody({ sharing, onClose, onCopy, onMakePublic, googleProvider }: ShareDialogProps & { sharing: ShareSnapshot; googleProvider: ReturnType<typeof providerLabel> }) {
  const google = sharing.file.accountProvider === googleProvider
  return (
    <div className="grid gap-4">
      {sharing.pending ? <p role="status" className="text-sm text-dim">Creating share link…</p> : null}
      {sharing.url !== '' ? <ShareLinkField sharing={sharing} /> : null}
      <ShareActions sharing={sharing} onClose={onClose} onCopy={onCopy} />
      {sharing.copied ? <Toast message="Share link copied" /> : null}
      {sharing.error !== '' ? <p role="alert" className="text-sm text-danger">{sharing.error}</p> : null}
      {google && sharing.url !== '' ? <PublicLinkPanel sharing={sharing} onMakePublic={onMakePublic} /> : null}
    </div>
  )
}

export function ShareLinkDialog({ sharing, onClose, onCopy, onMakePublic, googleProvider }: ShareDialogProps) {
  if (sharing === null) return null
  return (
    <Dialog open title="Share link" description={sharing.file.name}
      onClose={() => { if (!sharing.makingPublic) onClose() }}>
      <ShareBody sharing={sharing} onClose={onClose} onCopy={onCopy} onMakePublic={onMakePublic} googleProvider={googleProvider} />
    </Dialog>
  )
}
