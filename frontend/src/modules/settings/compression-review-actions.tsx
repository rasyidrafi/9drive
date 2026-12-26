import { useState } from 'react'
import { Button } from '@/components/ui/button'
import type { ReviewAction, useReviewAction } from './compression-review-action-state'

type ActionProps = {
  id: string
  blockedReason: string
  action: ReturnType<typeof useReviewAction>
  onClose: () => void
}

export function ReviewActions({ id, blockedReason, action, onClose }: ActionProps) {
  const [confirming, setConfirming] = useState(false)
  const [actionError, setActionError] = useState('')
  const blockedNoteId = `${id}-blocked`
  const { busy, runAction } = action

  function changeConfirmation(confirm: boolean) {
    setConfirming(confirm)
    setActionError('')
  }

  function submit(choice: ReviewAction) {
    if (busy !== null) return
    setActionError('')
    void runAction(choice, setActionError)
  }

  return (
    <>
      {actionError && <p className="compression-review__error" role="alert">{actionError}</p>}
      {blockedReason && <p id={blockedNoteId} className="compression-review__blocked">{blockedReason}</p>}
      {confirming ? (
        <ReplaceConfirmation id={`${id}-confirm`} busy={busy} onCancel={() => changeConfirmation(false)} onReplace={() => submit('replace')} />
      ) : (
        <div className="compression-review__footer">
          <Button type="button" variant="ghost" disabled={busy !== null} onClick={onClose}>Close</Button>
          <div className="compression-review__actions">
            <Button type="button" variant="outline" disabled={busy !== null} onClick={() => submit('discard')}>
              {busy === 'discard' ? 'Keeping original…' : 'Keep original'}
            </Button>
            <Button type="button" variant="danger" disabled={busy !== null || blockedReason !== ''}
              aria-describedby={blockedReason ? blockedNoteId : undefined} onClick={() => changeConfirmation(true)}>
              Replace original
            </Button>
          </div>
        </div>
      )}
    </>
  )
}

type ConfirmationProps = { id: string; busy: ReviewAction | null; onCancel: () => void; onReplace: () => void }

function ReplaceConfirmation({ id, busy, onCancel, onReplace }: ConfirmationProps) {
  return (
    <div className="compression-review__confirm" role="group" aria-labelledby={id}>
      <p id={id}>
        <strong>Replace original permanently?</strong> The original file will be deleted and the compressed copy will take its place. This cannot be undone.
      </p>
      <div className="compression-review__actions">
        <Button type="button" variant="outline" disabled={busy !== null} onClick={onCancel}>Cancel</Button>
        <Button type="button" variant="danger" disabled={busy !== null} onClick={onReplace}>
          {busy === 'replace' ? 'Replacing…' : 'Replace permanently'}
        </Button>
      </div>
    </div>
  )
}
