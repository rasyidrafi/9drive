import { lazy, Suspense } from 'react'
import './compression-review-player.css'

export type Dimensions = { width: number; height: number; durationSeconds?: number }

export type CompressionReviewPlayerProps = {
  url: string
  mimeType: string
  title: string
  onDimensions: (dimensions: Dimensions) => void
  onError: () => void
}

const ReviewPlayer = lazy(() => import('./compression-review-player-media'))

export function CompressionReviewPlayer(props: CompressionReviewPlayerProps) {
  return (
    <Suspense fallback={<div className="compression-review-player-loading" role="status">Loading preview…</div>}>
      <ReviewPlayer key={`${props.mimeType}:${props.url}`} {...props} />
    </Suspense>
  )
}
