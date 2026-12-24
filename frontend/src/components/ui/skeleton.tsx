import './skeleton.css'

type SkeletonProps = {
  label: string
  variant?: 'rows' | 'gallery' | 'people' | 'files' | 'folders' | 'preview' | 'inline'
  count?: number
  compact?: boolean
  scale?: string
  page?: boolean
}

/** One announcement per region, independent of the number of placeholders. */
export function Skeleton({ label, variant = 'rows', count, compact, scale, page }: SkeletonProps) {
  const drive = variant === 'files' || variant === 'folders'
  const single = variant === 'inline' || variant === 'preview'
  const items = count ?? (variant === 'rows' ? 3 : variant === 'folders' ? 7 : 12)
  return (
    <span role="status" className={`skeleton skeleton-${variant}`} data-compact={compact}>
      <span className="sr-only">{label}</span>
      {page && <span aria-hidden="true" className="skeleton-header"><span /><span /></span>}
      {single ? <span className="skeleton-fill" aria-hidden="true" /> : <>
        {variant === 'gallery' && <span className="skeleton-date" aria-hidden="true" />}
        <span aria-hidden="true" className={drive ? `folio-${variant}` : 'skeleton-group'} data-scale={scale}>
          {Array.from({ length: items }, (_, i) => (
            <span key={i} className={variant === 'folders' ? 'skeleton-item folio-item' : 'skeleton-item'}>
              <span /><span />
            </span>
          ))}
        </span>
      </>}
    </span>
  )
}
