import type { CSSProperties } from 'react'
import type { timelineMetrics } from '@/lib/gallery-virtualization'

export function galleryGeometry(metrics: ReturnType<typeof timelineMetrics>) {
  return {
    '--gallery-columns': metrics.columns,
    '--gallery-column-gap': `${metrics.columnGap}px`,
    '--gallery-tile-height': `${metrics.tileHeight}px`,
    '--gallery-name-height': `${metrics.nameHeight}px`,
    '--gallery-name-gap': `${metrics.nameGap}px`,
    '--gallery-heading-height': `${metrics.headingHeight}px`,
  } as CSSProperties
}
