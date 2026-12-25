import { useEffect, useState } from 'react'
import { ShieldCheck, TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Bone, Lines, LoadingRegion } from '@/components/ui/skeleton'
import { apiFetch } from '@/lib/api'
import {
  compressionModeNotice,
  compressionPolicySummary,
  compressionTargetCopy,
  loadCompressionPolicy,
  queueCompressionJobs,
  type CompressionPolicy,
  type CompressionQueueResult,
  type CompressionTarget,
} from '@/components/drive/compression'

type CompressionConfirmationProps = {
  target: CompressionTarget
  policy: CompressionPolicy | null
  loading: boolean
  loadError: string
  submitError: string
  pending: boolean
  onRetry: () => void
  onConfirm: () => void
  onClose: () => void
}

export function CompressionConfirmation({
  target, policy, loading, loadError, submitError, pending, onRetry, onConfirm, onClose,
}: CompressionConfirmationProps) {
  const copy = compressionTargetCopy(target)
  const notice = policy ? compressionModeNotice(policy) : null
  const replacing = policy?.mode === 'replace'

  return (
    <div className="grid gap-4">
      <p className="text-sm text-dim">{copy.scope}</p>

      {loading && !policy && <LoadingRegion label="Loading current compression settings…" className="grid gap-4">
        <div className="rounded-xl border border-line bg-inset p-3">
          <div className="flex h-5 items-center gap-2"><Bone w={16} h={16} /><Bone w="50%" h={14} /></div>
          <Lines width="94%" />
        </div>
        <Bone w="75%" h={12} />
      </LoadingRegion>}

      {!loading && loadError && !policy ? <div className="grid gap-3">
        <p role="alert" className="rounded-xl bg-inset p-3 text-sm text-danger">{loadError}</p>
        <div><Button type="button" variant="outline" size="sm" onClick={onRetry}>Retry settings</Button></div>
      </div> : null}

      {policy && notice ? <>
        <div
          role={replacing ? 'alert' : undefined}
          className={replacing
            ? 'rounded-xl border border-danger/40 bg-danger/10 p-3 text-sm'
            : 'rounded-xl border border-line bg-inset p-3 text-sm'}
        >
          <div className={`flex items-center gap-2 font-semibold ${replacing ? 'text-danger' : 'text-ink'}`}>
            {replacing ? <TriangleAlert size={16} aria-hidden="true" /> : <ShieldCheck size={16} aria-hidden="true" />}
            {notice.title}
          </div>
          <p className={`mt-1.5 ${replacing ? 'text-ink' : 'text-dim'}`}>{notice.body}</p>
        </div>
        <p className="text-xs text-dim">{compressionPolicySummary(policy)}</p>
      </> : null}

      {submitError ? <p role="alert" className="rounded-xl bg-inset p-3 text-sm text-danger">{submitError}</p> : null}

      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" disabled={pending} onClick={onClose}>Cancel</Button>
        <Button
          type="button"
          variant={replacing ? 'danger' : 'default'}
          disabled={pending || loading || !policy}
          onClick={onConfirm}
        >
          {pending ? 'Queueing…' : notice?.confirmLabel ?? 'Queue compression'}
        </Button>
      </div>
    </div>
  )
}

export function CompressionDialog({ target, onClose, onQueued }: {
  target: CompressionTarget
  onClose: () => void
  onQueued: (result: CompressionQueueResult, target: CompressionTarget) => void
}) {
  const [policy, setPolicy] = useState<CompressionPolicy | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [submitError, setSubmitError] = useState('')
  const [pending, setPending] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const copy = compressionTargetCopy(target)

  useEffect(() => {
    setSubmitError('')
    setPending(false)
    setAttempt(0)
  }, [target])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setLoadError('')
    setPolicy(null)
    loadCompressionPolicy((path, options) => apiFetch<unknown>(path, options), controller.signal)
      .then((nextPolicy) => {
        if (!controller.signal.aborted) setPolicy(nextPolicy)
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setLoadError(error instanceof Error ? error.message : 'Failed to load compression settings')
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [target, attempt])

  function close() {
    if (!pending) onClose()
  }

  async function queueCompression() {
    if (!target || !policy || pending || loading) return
    setPending(true)
    setSubmitError('')
    try {
      const result = await queueCompressionJobs((path, options) => apiFetch<unknown>(path, options), target, policy.mode)
      onQueued(result, target)
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : 'Failed to queue compression')
      // Reload the current policy before another confirmation so a changed
      // mode can never be submitted with the previously shown snapshot.
      setPolicy(null)
      setLoading(true)
      setAttempt((value) => value + 1)
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog open title={copy.title} description={copy.description} onClose={close}>
      <CompressionConfirmation
        target={target}
        policy={policy}
        loading={loading}
        loadError={loadError}
        submitError={submitError}
        pending={pending}
        onRetry={() => setAttempt((value) => value + 1)}
        onConfirm={() => void queueCompression()}
        onClose={close}
      />
    </Dialog>
  )
}
