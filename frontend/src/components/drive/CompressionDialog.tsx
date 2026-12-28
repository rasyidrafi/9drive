import { CompressionOverride } from './CompressionOverride'
import type { WorkerChoice } from './compression-profiles'
import { ShieldCheck, TriangleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import {
  type CompressionPolicy,
  type CompressionQueueResult,
  type CompressionTarget,
  compressionModeNotice,
  compressionPolicySummary,
  compressionTargetCopy,
  loadCompressionPolicy,
  queueCompressionJobs,
} from '@/components/drive/compression'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Bone, Lines, LoadingRegion } from '@/components/ui/skeleton'
import { apiFetch } from '@/lib/api'

type CompressionConfirmationProps = {
  target: CompressionTarget
  override?: WorkerChoice
  onOverride?: (choice?: WorkerChoice) => void
  policy: CompressionPolicy | null
  loading: boolean
  loadError: string
  submitError: string
  pending: boolean
  onRetry: () => void
  onConfirm: () => void
  onClose: () => void
}

function CompressionSettingsLoading() {
  return (
    <LoadingRegion label="Loading current compression settings…" className="grid gap-4">
      <div className="rounded-xl border border-line bg-inset p-3">
        <div className="flex h-5 items-center gap-2">
          <Bone w={16} h={16} />
          <Bone w="50%" h={14} />
        </div>
        <Lines width="94%" />
      </div>
      <Bone w="75%" h={12} />
    </LoadingRegion>
  )
}

function CompressionSettings({
  policy,
  loading,
  loadError,
  onRetry,
}: Pick<CompressionConfirmationProps, 'policy' | 'loading' | 'loadError' | 'onRetry'>) {
  if (policy) return <CompressionPolicyNotice policy={policy} />
  if (loading) return <CompressionSettingsLoading />
  if (!loadError) return null
  return (
    <div className="grid gap-3">
      <p role="alert" className="rounded-xl bg-inset p-3 text-sm text-danger">
        {loadError}
      </p>
      <div>
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          Retry settings
        </Button>
      </div>
    </div>
  )
}

function CompressionPolicyNotice({ policy }: { policy: CompressionPolicy }) {
  const notice = compressionModeNotice(policy)
  const replacing = policy.mode === 'replace'
  return (
    <div
      role={replacing ? 'alert' : undefined}
      className={
        replacing
          ? 'rounded-xl border border-danger/40 bg-danger/10 p-3 text-sm'
          : 'rounded-xl border border-line bg-inset p-3 text-sm'
      }
    >
      <div
        className={`flex items-center gap-2 font-semibold ${replacing ? 'text-danger' : 'text-ink'}`}
      >
        {replacing ? (
          <TriangleAlert size={16} aria-hidden="true" />
        ) : (
          <ShieldCheck size={16} aria-hidden="true" />
        )}
        {notice.title}
      </div>
      <p className={`mt-1.5 ${replacing ? 'text-ink' : 'text-dim'}`}>{notice.body}</p>
    </div>
  )
}

export function CompressionConfirmation(props: CompressionConfirmationProps) {
  const { target, submitError, override, onOverride, ...settings } = props
  const copy = compressionTargetCopy(target)
  return (
    <div className="grid gap-4">
      <CompressionSettings {...settings} />
      {props.policy && onOverride && <CompressionOverride policy={props.policy} target={target} pending={props.pending} value={override} onChange={onOverride} />}
      {props.policy && (
        <details className="text-sm text-dim">
          <summary className="w-fit cursor-pointer text-accent">Compression details</summary>
          <div className="mt-2 grid gap-2 text-xs">
            <p>{copy.scope}</p>
            <p>The worker chooses the output format before encoding. If it saves less than 5%, the original stays unchanged. Conversions may omit metadata or extra tracks.</p>
            <p>Videos up to 3 hours are capped at 30 fps. Lower frame rates stay unchanged.</p>
            <p>{compressionPolicySummary(props.policy)}</p>
          </div>
        </details>
      )}

      {submitError ? (
        <p role="alert" className="rounded-xl bg-inset p-3 text-sm text-danger">
          {submitError}
        </p>
      ) : null}

      <CompressionConfirmationButtons {...settings} />
    </div>
  )
}

function CompressionConfirmationButtons({
  policy,
  loading,
  pending,
  onClose,
  onConfirm,
}: Pick<CompressionConfirmationProps, 'policy' | 'loading' | 'pending' | 'onClose' | 'onConfirm'>) {
  const notice = policy ? compressionModeNotice(policy) : null
  return (
    <div className="flex flex-wrap justify-end gap-2">
      <Button type="button" variant="outline" disabled={pending} onClick={onClose}>
        Cancel
      </Button>
      <Button
        type="button"
        variant={notice?.mode === 'replace' ? 'danger' : 'default'}
        loading={pending}
        disabled={loading || !policy}
        onClick={onConfirm}
      >
        {notice?.confirmLabel ?? 'Queue compression'}
      </Button>
    </div>
  )
}

type CompressionDialogProps = {
  target: CompressionTarget
  onClose: () => void
  onQueued: (result: CompressionQueueResult, target: CompressionTarget) => void
}

type PolicyRequest = { target: CompressionTarget }
type PolicySnapshot = {
  request: PolicyRequest
  policy: CompressionPolicy | null
  loadError: string
}

function useCompressionPolicy(request: PolicyRequest) {
  const [snapshot, setSnapshot] = useState<PolicySnapshot | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    loadCompressionPolicy((path, options) => apiFetch<unknown>(path, options), controller.signal)
      .then((policy) => {
        if (!controller.signal.aborted) setSnapshot({ request, policy, loadError: '' })
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          const loadError =
            error instanceof Error ? error.message : 'Failed to load compression settings'
          setSnapshot({ request, policy: null, loadError })
        }
      })
    return () => controller.abort()
  }, [request])
  return snapshot?.request === request ? snapshot : null
}

function useCompressionConfirmation({ target, onClose, onQueued }: CompressionDialogProps) {
  const [override, setOverride] = useState<WorkerChoice>()
  const [request, setRequest] = useState<PolicyRequest>({ target })
  const [submission, setSubmission] = useState<{
    request: PolicyRequest
    pending: boolean
    error: string
  } | null>(null)
  if (request.target !== target) {
    setRequest({ target })
    setSubmission(null)
    setOverride(undefined)
  }
  const snapshot = useCompressionPolicy(request)
  const policy = snapshot?.policy ?? null
  const pending = submission?.request === request && submission.pending

  function retry() {
    setOverride(undefined)
    setRequest((current) => (current === request ? { target } : current))
  }

  function close() {
    if (!pending) onClose()
  }

  async function queueCompression() {
    if (!policy || pending) return
    setSubmission({ request, pending: true, error: '' })
    try {
      const result = await queueCompressionJobs(apiFetch<unknown>, { target, mode: policy.mode, override })
      onQueued(result, target)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to queue compression'
      setSubmission((current) =>
        current?.request === request ? { ...current, error: message } : current,
      )
      retry()
    } finally {
      setSubmission((current) =>
        current?.request === request ? { ...current, pending: false } : current,
      )
    }
  }

  return {
    target,
    policy,
    loading: !snapshot,
    loadError: snapshot?.loadError ?? '',
    submitError: submission?.error ?? '',
    pending,
    onRetry: retry,
    override, onOverride: setOverride,
    onConfirm: () => void queueCompression(),
    onClose: close,
  }
}

export function CompressionDialog(props: CompressionDialogProps) {
  const confirmation = useCompressionConfirmation(props)
  const copy = compressionTargetCopy(props.target)
  return (
    <Dialog open busy={confirmation.pending} title={copy.title} description={copy.description} onClose={confirmation.onClose}>
      <CompressionConfirmation {...confirmation} />
    </Dialog>
  )
}
