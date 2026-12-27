import { AlertCircle, CheckCircle2, Cloud, Database, HardDrive } from 'lucide-react'
import { useToast } from '@/components/ui/toast'
import type { Feedback } from './storage-feedback'
import './storage-ui.css'

function SuccessToast({ message }: { message: string }) {
  return useToast(message).toast
}

export function StorageNotice({ feedback, inline = false }: { feedback?: Feedback | null; inline?: boolean }) {
  if (!feedback) return null
  if (!feedback.error && !inline) return <SuccessToast key={feedback.text} message={feedback.text} />
  const Icon = feedback.error ? AlertCircle : CheckCircle2
  return (
    <p className="storage-notice" role={feedback.error ? 'alert' : 'status'}>
      <Icon aria-hidden="true" size={16} />{feedback.text}
    </p>
  )
}

export function ProviderBadge({ provider }: { provider: string }) {
  const Icon = provider === 's3' ? Database : provider === 'google_drive' ? Cloud : HardDrive
  return <span className="storage-icon"><Icon aria-hidden="true" size={18} /></span>
}
