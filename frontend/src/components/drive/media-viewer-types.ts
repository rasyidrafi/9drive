export type Media = { id: string; thumbnailVersion: string; name: string; mimeType?: string; compressed?: boolean }
export type Direction = -1 | 1
export type Pan = { left: number; top: number }
export type Notify = (message: string, error?: boolean) => void
export type MediaViewerProps = {
  index: number
  count: number
  fileAt: (index: number) => Media
  caption: string
  starred?: boolean
  onStar: () => Promise<boolean>
  select: (index: number) => void
  close: () => void
  hasMore?: boolean
  loadMore?: () => void
  autoLoad?: boolean
}
