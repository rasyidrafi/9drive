import { AlertCircle, CheckCircle2, Cloud, Database, HardDrive } from 'lucide-react'
import type { Feedback } from './storage-feedback'
import './storage-ui.css'

export function StorageNotice({ feedback }: { feedback?: Feedback | null }) {
  if (!feedback) return null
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
