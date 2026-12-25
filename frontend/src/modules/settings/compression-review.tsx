import { useEffect, useId, useState } from 'react'
import { AlertTriangle, Clock, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Dialog } from '@/components/ui/dialog'
import { API_URL, apiFetch, formatBytes, formatDate } from '@/lib/api'
import './compression-review.css'

export type CompressionReviewJob = {
  id: string
  fileId: string
  name: string
  mimeType: string
  outputMime: string | null
  originalBytes: string
  outputBytes: string | null
  expiresAt: string | null
}

export type CompressionReviewProps = {
  job: CompressionReviewJob
  onClose: () => void
  onChanged: () => void
}

type CompressionSide = 'original' | 'output'
type MediaKind = 'image' | 'video'

type PreviewTokenState =
  | { status: 'loading'; jobId: string }
  | { status: 'ready'; jobId: string; token: string }
  | { status: 'error'; jobId: string; message: string }

type Dimensions = { width: number; height: number }

const mimeLabels: Record<string, string> = {
  'image/avif': 'AVIF',
  'image/gif': 'GIF',
  'image/heic': 'HEIC',
  'image/heif': 'HEIF',
  'image/jpeg': 'JPEG',
  'image/jpg': 'JPEG',
  'image/png': 'PNG',
  'image/svg+xml': 'SVG',
  'image/tiff': 'TIFF',
  'image/webp': 'WebP',
  'video/mp4': 'MP4',
  'video/quicktime': 'MOV',
  'video/webm': 'WebM',
  'video/x-matroska': 'MKV',
}

/** Human-readable format labels for the review panes. */
export function formatCompressionMime(mimeType: string | null | undefined): string {
  if (!mimeType) return 'Unknown'
  const normalized = mimeType.split(';')[0].trim().toLowerCase()
  if (!normalized) return 'Unknown'
  const label = mimeLabels[normalized]
  if (label) return label
  const subtype = normalized.includes('/') ? normalized.slice(normalized.indexOf('/') + 1) : normalized
  return subtype ? subtype.toUpperCase() : 'Unknown'
}

export function compressionMediaKind(mimeType: string | null | undefined): MediaKind | null {
  if (!mimeType) return null
  const normalized = mimeType.trim().toLowerCase()
  if (normalized.startsWith('image/')) return 'image'
  if (normalized.startsWith('video/')) return 'video'
  return null
}

/** Build a short-lived, job-scoped preview URL. The preview token is the only credential in the URL. */
export function compressionPreviewUrl(jobId: string, side: CompressionSide, token: string): string {
  return `${API_URL}/compression/jobs/${encodeURIComponent(jobId)}/${side}?token=${encodeURIComponent(token)}`
}

function positiveByteCount(value: string | null | undefined): bigint | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const bytes = BigInt(trimmed)
  return bytes > 0n ? bytes : null
}

export type CompressionSavings = {
  savedBytes: bigint
  percent: number
  meetsThreshold: boolean
}

/**
 * Exact integer comparison for the 5% floor: output * 100 <= original * 95.
 * BigInt keeps large byte counts exact instead of rounding through Number.
 */
export function compressionSavings(originalBytes: string | null | undefined, outputBytes: string | null | undefined): CompressionSavings | null {
  const original = positiveByteCount(originalBytes)
  const output = positiveByteCount(outputBytes)
  if (original === null || output === null) return null
  const savedBytes = original - output
  const meetsThreshold = savedBytes > 0n && output * 100n <= original * 95n
  const percent = Number((savedBytes * 1000n) / original) / 10
  return { savedBytes, percent, meetsThreshold }
}

function formatPercent(percent: number): string {
  if (!Number.isFinite(percent)) return '0'
  const rounded = Math.round(percent * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

/** Relative time until the staged output is discarded; empty for a missing or invalid date. */
export function relativeExpiry(expiresAt: string | null | undefined, now = Date.now()): string {
  if (!expiresAt) return ''
  const time = Date.parse(expiresAt)
  if (!Number.isFinite(time)) return ''
  const remaining = time - now
  if (remaining <= 0) return 'expired'
  const minutes = Math.floor(remaining / 60_000)
  if (minutes < 1) return 'in less than a minute'
  if (minutes < 60) return `in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `in ${hours} ${hours === 1 ? 'hour' : 'hours'}`
  const days = Math.floor(hours / 24)
  return `in ${days} ${days === 1 ? 'day' : 'days'}`
}

function errorText(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message ? reason.message : fallback
}

export function CompressionReview({ job, onClose, onChanged }: CompressionReviewProps) {
  const id = useId()
  const originalHeadingId = `${id}-original`
  const outputHeadingId = `${id}-output`
  const confirmHeadingId = `${id}-confirm`
  const blockedNoteId = `${id}-blocked`

  const [previewAttempt, setPreviewAttempt] = useState(0)
  const [tokenState, setTokenState] = useState<PreviewTokenState>({ status: 'loading', jobId: job.id })
  const [mediaFailed, setMediaFailed] = useState<{ original: boolean; output: boolean }>({ original: false, output: false })
  const [dimensions, setDimensions] = useState<{ original: Dimensions | null; output: Dimensions | null }>({ original: null, output: null })
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState<'replace' | 'discard' | null>(null)
  const [actionError, setActionError] = useState('')

  useEffect(() => {
    setConfirming(false)
    setActionError('')
  }, [job.id])

  useEffect(() => {
    let active = true
    const controller = new AbortController()
    setTokenState({ status: 'loading', jobId: job.id })
    setMediaFailed({ original: false, output: false })
    setDimensions({ original: null, output: null })
    void apiFetch<{ token?: unknown }>(`/compression/jobs/${encodeURIComponent(job.id)}/preview`, {
      method: 'POST',
      body: JSON.stringify({}),
      signal: controller.signal,
    }).then((data) => {
      if (!active) return
      if (!data || typeof data.token !== 'string' || !data.token) {
        setTokenState({ status: 'error', jobId: job.id, message: 'The server did not return a preview token.' })
        return
      }
      setTokenState({ status: 'ready', jobId: job.id, token: data.token })
    }).catch((reason) => {
      if (!active || controller.signal.aborted) return
      setTokenState({ status: 'error', jobId: job.id, message: errorText(reason, 'Could not load previews. Try again.') })
    })
    return () => {
      active = false
      controller.abort()
    }
  }, [job.id, previewAttempt])

  const token = tokenState.jobId === job.id && tokenState.status === 'ready' ? tokenState.token : null
  const previewError = tokenState.jobId === job.id && tokenState.status === 'error' ? tokenState.message : ''
  const previewLoading = !token && !previewError

  const outputAvailable = Boolean(job.outputMime && job.outputBytes)
  const savings = outputAvailable ? compressionSavings(job.originalBytes, job.outputBytes) : null
  const canReplace = Boolean(savings?.meetsThreshold)
  const savedLabel = !outputAvailable
    ? 'Unavailable'
    : savings && savings.savedBytes > 0n
      ? `${formatBytes(savings.savedBytes)} (${formatPercent(savings.percent)}%)`
      : savings
        ? 'No savings'
        : 'Unavailable'
  const replaceBlockedReason = !outputAvailable
    ? 'Compressed output is unavailable, so the original cannot be replaced.'
    : !savings
      ? 'The size comparison is unavailable, so the original cannot be replaced.'
      : !savings.meetsThreshold
        ? 'The compressed copy does not meet the required 5% size reduction.'
        : ''

  const expiry = job.expiresAt && Number.isFinite(Date.parse(job.expiresAt)) ? job.expiresAt : null
  const expiryRelative = expiry ? relativeExpiry(expiry) : ''

  function requestClose() {
    if (busy === null) onClose()
  }

  function retryPreview() {
    setPreviewAttempt((attempt) => attempt + 1)
  }

  function markFailed(side: CompressionSide) {
    setMediaFailed((current) => side === 'original' ? { ...current, original: true } : { ...current, output: true })
  }

  function updateDimensions(side: CompressionSide, width: number, height: number) {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return
    setDimensions((current) => side === 'original'
      ? { ...current, original: { width, height } }
      : { ...current, output: { width, height } })
  }

  async function runAction(action: 'replace' | 'discard') {
    if (busy !== null) return
    setBusy(action)
    setActionError('')
    try {
      await apiFetch<void>(`/compression/jobs/${encodeURIComponent(job.id)}/${action}`, {
        method: 'POST',
        body: JSON.stringify({}),
      })
    } catch (reason) {
      setActionError(errorText(reason, action === 'replace' ? 'Could not replace the original. Try again.' : 'Could not keep the original. Try again.'))
      setBusy(null)
      return
    }
    setBusy(null)
    onChanged()
    onClose()
  }

  function renderPane(side: CompressionSide, title: string, headingId: string, mimeType: string | null, bytes: string | null, available: boolean) {
    const kind = available ? compressionMediaKind(mimeType) : null
    const formatLabel = available && mimeType ? formatCompressionMime(mimeType) : 'Unavailable'
    const sizeLabel = bytes ? formatBytes(bytes) : 'Unavailable'
    const failed = mediaFailed[side]
    const dims = dimensions[side]
    const dimsLabel = !available || kind === null || previewError
      ? 'Unavailable'
      : dims
        ? `${dims.width} × ${dims.height}`
        : failed
          ? 'Unavailable'
          : <Skeleton variant="inline" label="Loading dimensions…" />
    const url = token && kind && available ? compressionPreviewUrl(job.id, side, token) : null

    let stage
    if (!available) {
      stage = <p className="compression-review__stage-state">Compressed output is unavailable.</p>
    } else if (kind === null) {
      stage = <p className="compression-review__stage-state">Preview is not available for this file type.</p>
    } else if (previewError) {
      stage = <p className="compression-review__stage-state">Preview unavailable.</p>
    } else if (previewLoading || !url) {
      stage = <Skeleton variant="preview" label="Loading preview…" />
    } else if (failed) {
      stage = (
        <div className="compression-review__stage-state">
          <p>Preview could not be loaded.</p>
          <Button type="button" size="sm" variant="outline" onClick={retryPreview}>
            <RefreshCw size={14} aria-hidden="true" />Retry preview
          </Button>
        </div>
      )
    } else if (kind === 'video') {
      stage = (
        <video
          key={`${job.id}:${side}:${token}`}
          src={url}
          controls
          preload="metadata"
          playsInline
          aria-label={`${title} video: ${job.name}`}
          onLoadedMetadata={(event) => {
            const video = event.currentTarget
            updateDimensions(side, video.videoWidth, video.videoHeight)
          }}
          onError={() => markFailed(side)}
        />
      )
    } else {
      stage = (
        <img
          key={`${job.id}:${side}:${token}`}
          src={url}
          alt={`${title}: ${job.name}`}
          decoding="async"
          draggable={false}
          onLoad={(event) => {
            const image = event.currentTarget
            updateDimensions(side, image.naturalWidth, image.naturalHeight)
          }}
          onError={() => markFailed(side)}
        />
      )
    }

    return (
      <section className="compression-review__pane" aria-labelledby={headingId}>
        <header className="compression-review__pane-head">
          <h3 id={headingId} className="compression-review__pane-title">{title}</h3>
          <span className="compression-review__badge">{formatLabel}</span>
        </header>
        <div className="compression-review__stage" aria-busy={previewLoading || undefined}>
          {stage}
        </div>
        <dl className="compression-review__facts">
          <div>
            <dt>Format</dt>
            <dd>{formatLabel}</dd>
          </div>
          <div>
            <dt>Dimensions</dt>
            <dd>{dimsLabel}</dd>
          </div>
          <div>
            <dt>Size</dt>
            <dd>{sizeLabel}</dd>
          </div>
        </dl>
      </section>
    )
  }

  return (
    <Dialog
      open
      title="Review compressed copy"
      description={job.name}
      onClose={requestClose}
      className="compression-review-dialog"
    >
      <div className="compression-review" data-file-id={job.fileId} aria-busy={previewLoading || busy !== null || undefined}>
        <dl className="compression-review__summary">
          <div>
            <dt>Original</dt>
            <dd>{formatBytes(job.originalBytes)}</dd>
          </div>
          <div>
            <dt>Compressed</dt>
            <dd>{outputAvailable ? formatBytes(job.outputBytes) : 'Unavailable'}</dd>
          </div>
          <div>
            <dt>Saved</dt>
            <dd>{savedLabel}</dd>
          </div>
        </dl>

        {previewError && (
          <div className="compression-review__preview-error" role="alert">
            <p>{previewError}</p>
            <Button type="button" size="sm" variant="outline" onClick={retryPreview}>
              <RefreshCw size={14} aria-hidden="true" />Retry preview
            </Button>
          </div>
        )}

        <div className="compression-review__grid">
          {renderPane('original', 'Original', originalHeadingId, job.mimeType, job.originalBytes, true)}
          {renderPane('output', 'Compressed', outputHeadingId, job.outputMime, job.outputBytes, outputAvailable)}
        </div>

        <div className="compression-review__expiry">
          <Clock size={16} aria-hidden="true" />
          {expiry ? (
            <p>
              Output expires <time dateTime={expiry}>{formatDate(expiry)}</time>
              {expiryRelative ? ` (${expiryRelative})` : ''}. After that, only the original is kept.
            </p>
          ) : (
            <p>No review expiration is set.</p>
          )}
        </div>

        <div className="compression-review__warning" role="note">
          <AlertTriangle size={18} aria-hidden="true" />
          <p><strong>Replacing permanently deletes the original.</strong> Keep original discards the compressed copy and leaves your file unchanged.</p>
        </div>

        {actionError && <p className="compression-review__error" role="alert">{actionError}</p>}
        {!canReplace && replaceBlockedReason && <p id={blockedNoteId} className="compression-review__blocked">{replaceBlockedReason}</p>}

        {confirming ? (
          <div className="compression-review__confirm" role="group" aria-labelledby={confirmHeadingId}>
            <p id={confirmHeadingId}>
              <strong>Replace original permanently?</strong> The original file will be deleted and the compressed copy will take its place. This cannot be undone.
            </p>
            <div className="compression-review__actions">
              <Button
                type="button"
                variant="outline"
                disabled={busy !== null}
                onClick={() => { setConfirming(false); setActionError('') }}
              >
                Cancel
              </Button>
              <Button type="button" variant="danger" disabled={busy !== null} onClick={() => void runAction('replace')}>
                {busy === 'replace' ? 'Replacing…' : 'Replace permanently'}
              </Button>
            </div>
          </div>
        ) : (
          <div className="compression-review__footer">
            <Button type="button" variant="ghost" disabled={busy !== null} onClick={requestClose}>Close</Button>
            <div className="compression-review__actions">
              <Button type="button" variant="outline" disabled={busy !== null} onClick={() => void runAction('discard')}>
                {busy === 'discard' ? 'Keeping original…' : 'Keep original'}
              </Button>
              <Button
                type="button"
                variant="danger"
                disabled={busy !== null || !canReplace}
                aria-describedby={!canReplace && replaceBlockedReason ? blockedNoteId : undefined}
                onClick={() => { setActionError(''); setConfirming(true) }}
              >
                Replace original
              </Button>
            </div>
          </div>
        )}
      </div>
    </Dialog>
  )
}
