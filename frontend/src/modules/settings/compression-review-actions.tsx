import { useState } from 'react'
import { Button } from '@/components/ui/button'
import type { ReviewAction, useReviewAction } from './compression-review-action-state'

type ActionProps = {
  id: string
  blockedReason: string
  previewsReady: boolean
  action: ReturnType<typeof useReviewAction>
}

export function ReviewActions({ id, blockedReason, previewsReady, action }: ActionProps) {
  const [confirming, setConfirming] = useState(false)
  const [actionError, setActionError] = useState('')
  const blockedNoteId = `${id}-blocked`
  const { busy, runAction } = action

  function changeConfirmation(confirm: boolean) {
    setConfirming(confirm)
    setActionError('')
  }

  function submit(choice: ReviewAction) {
    if (busy !== null || (choice === 'replace' && (!previewsReady || blockedReason !== ''))) return
    setActionError('')
    void runAction(choice, setActionError)
  }

  return (
    <div className="compression-review__footer">
      {actionError && <p className="compression-review__error" role="alert">{actionError}</p>}
      {blockedReason && <p id={blockedNoteId} className="compression-review__blocked">{blockedReason}</p>}
      {confirming ? (
        <ReplaceConfirmation id={`${id}-confirm`} busy={busy} disabled={!previewsReady || blockedReason !== ''} onCancel={() => changeConfirmation(false)} onReplace={() => submit('replace')} />
      ) : (
        <>
          <p className="compression-review__warning" role="note">Replacing permanently deletes the original.</p>
          <p className="compression-review__description">Keeping the original discards the compressed copy.</p>
          <div className="compression-review__actions">
            <Button type="button" size="sm" variant="outline" loading={busy === 'discard'} disabled={busy !== null} onClick={() => submit('discard')}>
              Keep original
            </Button>
            <Button type="button" size="sm" disabled={busy !== null || blockedReason !== '' || !previewsReady}
              aria-describedby={blockedReason ? blockedNoteId : undefined} onClick={() => changeConfirmation(true)}>
              Replace original
            </Button>
          </div>
        </>
      )}
    </div>
  )
}

type ConfirmationProps = { id: string; busy: ReviewAction | null; disabled: boolean; onCancel: () => void; onReplace: () => void }

function ReplaceConfirmation({ id, busy, disabled, onCancel, onReplace }: ConfirmationProps) {
  return (
    <div className="compression-review__confirm" role="group" aria-labelledby={id}>
      <p id={id}>
        Permanently replace this file with the compressed copy? This cannot be undone.
      </p>
      <div className="compression-review__actions">
        <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={onCancel}>Cancel</Button>
        <Button type="button" size="sm" variant="danger" loading={busy === 'replace'} disabled={busy !== null || disabled} onClick={onReplace}>
          Replace permanently
        </Button>
      </div>
    </div>
  )
}
