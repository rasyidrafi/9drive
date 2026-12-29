import type { ReactNode } from 'react'
import type { FilePresentation } from '@/data/drive-data'

export type Media = {
  id: string
  thumbnailVersion: string
  name: string
  mimeType?: string
  presentation?: FilePresentation
  compressed?: boolean
}
export type Direction = -1 | 1
export type Pan = { left: number; top: number }
export type Notify = (message: string, error?: boolean) => void
export type MediaViewerProps = {
  preferRecovery?: boolean
  initialTimestampMs?: number
  index: number
  count: number
  fileAt: (index: number) => Media
  availableAt?: (index: number) => Media | undefined
  caption: string
  starred?: boolean
  onStar: () => Promise<boolean>
  select: (index: number) => void
  close: () => void
  hasMore?: boolean
  loadMore?: () => void
  autoLoad?: boolean
  toolbarAction?: ReactNode
  hideInfo?: boolean
  asyncNavigation?: boolean
}
