import { SettingsSectionHeader } from '@/components/ui/settings-section-header'
import { Bone } from '@/components/ui/skeleton'
import { Database } from 'lucide-react'
import './processing-storage-summary.css'

export function ProcessingStorageSummary({ heading, label, description, total, rows }: {
  heading: string; label: string; description: string; total: string; rows: [string, string][]
}) {
  return <section className="processing-storage-summary" aria-label={heading}>
    <SettingsSectionHeader title={heading} />
    <div className="processing-storage-summary__content">
      <div className="processing-storage-summary__title"><Database size={18} aria-hidden="true" /><span>{label}</span><strong>{total}</strong></div>
      <p>{description}</p>
      <dl>{rows.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
    </div>
  </section>
}

export function ProcessingSummarySkeleton({ heading, rows }: { heading: string; rows: string[] }) {
  return <div className="processing-storage-summary">
    <SettingsSectionHeader title={heading} />
    <div className="processing-storage-summary__content">
      <div className="processing-storage-summary__title">
        <Bone w={18} h={18} /><Bone w={108} h={15} /><strong><Bone w={70} h={15} /></strong>
      </div>
      <p><Bone w="48%" h={12} /></p>
      <dl>{rows.map(name => <div key={name}><dt>{name}</dt><dd><Bone w={58} h={12} /></dd></div>)}</dl>
    </div>
  </div>
}
