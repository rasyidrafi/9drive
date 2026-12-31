import { useState, type FormEvent } from 'react'
import { apiFetch } from '@/lib/api'
import { discardThumbnails } from '@/lib/thumbnail-session'
import { storageChanged } from '@/modules/storage/storage-connections'
import { errorMessage, type Feedback } from '@/modules/storage/storage-feedback'
import { accountName, type ConnectedAccount } from '@/modules/storage/metrics'

export const S3_QUOTA_MAX_BYTES = 9223372036854775807n
const S3_DIGITS = /^\d+$/
export type S3EtagMode = 'auto' | 'strong' | 'dated'
export const emptyS3Form = {
  name: '',
  bucket: '',
  region: 'us-east-1',
  endpoint: '',
  accessKeyId: '',
  secretAccessKey: '',
  forcePathStyle: false,
  etagMode: 'auto' as S3EtagMode,
  quotaBytes: '',
}
export type S3Form = typeof emptyS3Form

function validateS3Form(form: S3Form) {
  const { name, bucket, region, quotaBytes } = form
  if (name.trim() === '' || bucket.trim() === '' || region.trim() === '')
    return 'Enter a display name, bucket, and region.'
  if (
    quotaBytes !== '' &&
    (!S3_DIGITS.test(quotaBytes) || BigInt(quotaBytes) > S3_QUOTA_MAX_BYTES)
  ) {
    return 'Enter a quota between 0 and 9,223,372,036,854,775,807 bytes, or leave it blank.'
  }
  return null
}

export function useQuotaSync(report: (feedback: Feedback | null) => void) {
  const [syncingId, setSyncingId] = useState<string | null>(null)

  async function sync(account: ConnectedAccount) {
    setSyncingId(account.id)
    try {
      const { auditQueued } = await apiFetch<{ auditQueued?: boolean }>(`/connected-accounts/${encodeURIComponent(account.id)}/sync-quota`, {
        method: 'POST',
      })
      storageChanged()
      report({ text: auditQueued ? `Quota audit queued for ${accountName(account)}.` : `Quota synced for ${accountName(account)}.` })
    } catch (reason) {
      report({
        text: errorMessage(reason, `Could not sync quota for ${accountName(account)}.`),
        error: true,
      })
    } finally {
      setSyncingId(null)
    }
  }

  return { syncingId, sync }
}

export function useDisconnectAccount(report: (feedback: Feedback | null) => void) {
  const [disconnecting, setDisconnecting] = useState(false)
  const [account, setAccount] = useState<ConnectedAccount | null>(null)
  const [error, setError] = useState('')

  async function disconnect() {
    if (account === null || disconnecting) return
    setDisconnecting(true)
    setError('')
    try {
      await apiFetch(`/connected-accounts/${encodeURIComponent(account.id)}`, { method: 'DELETE' })
      discardThumbnails()
      setAccount(null)
      report({ text: `${accountName(account)} disconnected.` })
      storageChanged()
    } catch (reason) {
      setError(errorMessage(reason, 'Could not disconnect this storage account.'))
    } finally {
      setDisconnecting(false)
    }
  }

  function request(accountToRemove: ConnectedAccount) {
    setError('')
    setAccount(accountToRemove)
  }

  function cancel() {
    if (!disconnecting) setAccount(null)
  }

  return { disconnecting, account, error, disconnect, request, cancel }
}

export function useS3Connection(report: (feedback: Feedback | null) => void) {
  const [open, setOpen] = useState(false)
  const [form, setForm] = useState(emptyS3Form)
  const [connecting, setConnecting] = useState(false)
  const [error, setError] = useState('')

  function close() {
    if (connecting) return
    setOpen(false)
    setError('')
    setForm(emptyS3Form)
  }

  async function connect(event: FormEvent) {
    event.preventDefault()
    if (connecting) return
    setError('')
    const validation = validateS3Form(form)
    if (validation !== null) {
      setError(validation)
      return
    }
    setConnecting(true)
    try {
      const { name, bucket, region, endpoint, quotaBytes } = form
      const { account } = await apiFetch<{ account: ConnectedAccount }>('/connected-accounts/s3', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          name: name.trim(),
          bucket: bucket.trim(),
          region: region.trim(),
          endpoint: endpoint.trim() || undefined,
          quotaBytes: quotaBytes || null,
        }),
      })
      setOpen(false)
      setForm(emptyS3Form)
      report({ text: `${accountName(account)} connected.` })
      storageChanged()
    } catch (reason) {
      setError(errorMessage(reason, 'Could not connect S3 storage.'))
    } finally {
      setConnecting(false)
    }
  }

  function change(key: keyof S3Form, value: string | boolean) {
    setForm((current) => ({ ...current, [key]: value }))
  }

  return { open, setOpen, form, connecting, error, close, connect, change }
}
