import { createContext, useContext, useLayoutEffect, type CSSProperties, type ReactNode } from 'react'
import './skeleton.css'

// Only geometry survives route changes. Never cache names, thumbnails or API results.
export const LayoutCounts = createContext<Map<string, number> | null>(null)

export function useLayoutCount(key: string | null, resolved: number | undefined, fallback: number) {
  const counts = useContext(LayoutCounts)
  useLayoutEffect(() => {
    if (!counts || !key || resolved === undefined) return
    counts.delete(key)
    if (counts.size >= 80) counts.delete(counts.keys().next().value!)
    counts.set(key, resolved)
  }, [counts, key, resolved])
  return resolved ?? (key ? counts?.get(key) : undefined) ?? fallback
}

/** Keep the real page layout in the DOM. Only its content slots are placeholders. */
export function LoadingRegion({ label, children, className = '', style }: {
  label: string; children: ReactNode; className?: string; style?: CSSProperties
}) {
  return <div className="skeleton" role="status">
    <span className="sr-only">{label}</span>
    <div className={className} aria-hidden="true" style={style}>{children}</div>
  </div>
}

export function Bone({ w, h, className = '' }: { w?: string | number; h?: string | number; className?: string }) {
  return <span className={`skeleton-bone ${className}`} style={{ width: w, height: h }} />
}

export function Lines({ width = '65%' }: { width?: string }) {
  return <span className="skeleton-lines"><Bone w={width} h={12} /><Bone w="49%" h={10} /></span>
}

export function EmptySkeleton({ label, action = true }: { label: string; action?: boolean }) {
  return <LoadingRegion label={label} className="folio-empty skeleton-empty">
    <Bone className="skeleton-illustration" />
    <Bone w={190} h={18} /><Bone w={310} h={12} />
    {action && <Bone w={116} h={36} />}
  </LoadingRegion>
}

export function Skeleton({ label, variant, count = 1 }: {
  label: string; variant: 'inline' | 'preview' | 'checks' | 'field'; count?: number
}) {
  if (variant === 'inline' || variant === 'preview') return (
    <span role="status" className={`skeleton skeleton-${variant}`}>
      <span className="sr-only">{label}</span><span aria-hidden="true" className="skeleton-bone" />
    </span>
  )
  if (variant === 'field') return <LoadingRegion label={label} className="storage-field"><Bone w="36%" h={21} /><Bone h={40} /></LoadingRegion>
  return <LoadingRegion label={label} className="storage-stack">
    {Array.from({ length: count }, (_, i) => <div key={i} className="storage-check">
      <Bone w={16} h={16} /><Bone w="62%" h={12} />
    </div>)}
  </LoadingRegion>
}
