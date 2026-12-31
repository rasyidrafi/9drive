import { Select, SelectSkeleton } from '@/components/ui/select'
import type { ChangeEventHandler, ReactNode } from 'react'
import { SettingsSectionHeader } from '@/components/ui/settings-section-header'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { SettingsJobFile, SettingsJobSummary } from './settings-job-row'

export function SettingsJobSection({ id, title, filters, children }: {
  id: string
  title: string
  filters?: ReactNode
  children: ReactNode
}) {
  return <section className="storage-stack settings-job-section" aria-labelledby={id}>
    <SettingsSectionHeader id={id} tabIndex={-1} title={title} wrap={filters !== undefined}>
      {filters}
    </SettingsSectionHeader>
    {children}
  </section>
}

export function SettingsJobFilters({ children, decorative }: { children: ReactNode; decorative?: boolean }) {
  return <div className="settings-job-filters" aria-hidden={decorative}>{children}</div>
}

export function SettingsJobFilter({ label, value, disabled, onChange, children }: {
  label: string
  value: string
  disabled?: boolean
  onChange: ChangeEventHandler<HTMLSelectElement>
  children: ReactNode
}) {
  return <label className="storage-field settings-job-filter">
    <span className="sr-only">{label}</span>
    <Select variant="sm" width="full" value={value} disabled={disabled} onChange={onChange}>{children}</Select>
  </label>
}

export function SettingsJobFiltersSkeleton({ count }: { count: number }) {
  return <SettingsJobFilters decorative>
    {Array.from({ length: count }, (_slot, index) => <div key={index} className="settings-job-filter">
      <SelectSkeleton variant="sm" width="full" />
    </div>)}
  </SettingsJobFilters>
}

type JobListLayout = 'history' | 'review'

export function SettingsJobList<T>({ items, pending, label, loadingLabel, layout, header, renderRow, empty }: {
  items: readonly T[] | null
  pending: boolean
  label: string
  loadingLabel: string
  layout?: JobListLayout
  header?: ReactNode
  renderRow: (item: T) => ReactNode
  empty: ReactNode
}) {
  if (items === null) return pending ? <SettingsJobListSkeleton label={loadingLabel} layout={layout} /> : null
  if (!items.length) return empty
  return <div>
    {header}
    <ul aria-label={label} aria-busy={pending || undefined}>{items.map(renderRow)}</ul>
  </div>
}

const PLACEHOLDER_ROWS = ['one', 'two', 'three']

export function SettingsJobListSkeleton({ label, layout = 'history' }: { label: string; layout?: JobListLayout }) {
  const review = layout === 'review'
  return <LoadingRegion label={label}>
    {review && <div className="settings-review-head"><Bone w={92} h={15} /></div>}
    {PLACEHOLDER_ROWS.map(row => <div key={row} className="settings-job-row">
      <SettingsJobSummary
        selection={review ? <Bone w={16} h={16} /> : undefined}
        file={<SettingsJobFile thumbnail={<Bone className="settings-file-thumbnail" />}>
          <Bone className="settings-job-name-placeholder" h={14} />
        </SettingsJobFile>}
        task={review ? undefined : <Bone w="65%" h={12} />}
        status={<Bone w="70%" h={12} />}
        action={review ? <Bone w={72} h={32} /> : <Bone w={16} h={12} />}
      />
    </div>)}
  </LoadingRegion>
}
