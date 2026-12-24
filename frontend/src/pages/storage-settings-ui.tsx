import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertCircle, CheckCircle2, Cloud, Database, HardDrive } from 'lucide-react'
import { apiFetch, formatBytes } from '@/lib/api'
import { createLatestDriveRequest } from '@/lib/drive-listing'
import { getAccountMetrics, type ConnectedAccount } from '@/pages/storage-metrics'
import './storage-settings.css'

export type Feedback = { text: string; error?: boolean }

export function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback
}

export function storageChanged() {
  window.dispatchEvent(new Event('9drive:storage-changed'))
}

export function useStorageAccounts() {
  const [accounts, setAccounts] = useState<ConnectedAccount[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [request] = useState(createLatestDriveRequest)

  const refresh = useCallback(() => {
    setLoading(true)
    return request.run(
      (signal) => apiFetch<{ accounts: ConnectedAccount[] }>('/connected-accounts', { signal }),
      (data) => { setAccounts(data.accounts); setError(''); setLoading(false) },
      (reason) => { setError(errorMessage(reason, 'Could not load connected storage.')); setLoading(false) },
    )
  }, [request])

  useEffect(() => {
    void refresh()
    window.addEventListener('9drive:storage-changed', refresh)
    return () => { window.removeEventListener('9drive:storage-changed', refresh); request.cancel() }
  }, [refresh, request])

  return { accounts, loading, error, refresh }
}

export function useGoogleStorageConnect(report: (feedback: Feedback | null) => void) {
  const [connecting, setConnecting] = useState(false)
  const popupRef = useRef<Window | null>(null)
  const pendingRef = useRef(false)

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      if (!popupRef.current || event.origin !== window.location.origin || event.source !== popupRef.current || event.data?.type !== 'GOOGLE_CONNECTED') return
      popupRef.current = null
      if (event.data.status === 'success') {
        report({ text: 'Google Drive connected.' })
        storageChanged()
      } else {
        report({ text: 'Google Drive could not be connected. Please try again.', error: true })
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [report])

  async function connect() {
    if (pendingRef.current) return
    if (popupRef.current && !popupRef.current.closed) {
      popupRef.current.focus()
      return
    }
    report(null)
    pendingRef.current = true
    setConnecting(true)
    let popup: Window | null = null
    try {
      popup = window.open('', '_blank', 'width=540,height=720')
      popupRef.current = popup
      if (popup) {
        popup.document.title = 'Connecting to Google Drive'
        if (popup.document.body) popup.document.body.textContent = 'Opening Google Drive…'
      }
      const { url } = await apiFetch<{ url: string }>('/connected-accounts/google/connect-url')
      if (!popup) window.location.assign(url)
      else if (!popup.closed) popup.location.assign(url)
    } catch (error) {
      popup?.close()
      popupRef.current = null
      report({ text: errorMessage(error, 'Could not start the Google Drive connection.'), error: true })
    } finally {
      pendingRef.current = false
      setConnecting(false)
    }
  }

  return { connect, connecting }
}

export function StorageNotice({ feedback }: { feedback?: Feedback | null }) {
  if (!feedback) return null
  const Icon = feedback.error ? AlertCircle : CheckCircle2
  return (
    <p className="storage-notice" role={feedback.error ? 'alert' : 'status'}>
      <Icon aria-hidden="true" size={16} />{feedback.text}
    </p>
  )
}

export function ProviderBadge({ provider }: { provider: string }) {
  const Icon = provider === 's3' ? Database : provider === 'google_drive' ? Cloud : HardDrive
  return <span className="storage-icon"><Icon aria-hidden="true" size={18} /></span>
}

export function StorageValues({ account }: { account: ConnectedAccount }) {
  const { used, total, available, uncapped } = getAccountMetrics(account)
  return (
    <dl className="storage-values">
      <div><dt>Used</dt><dd>{displayBytes(used)}</dd></div>
      <div><dt>Limit</dt><dd>{uncapped ? 'Uncapped' : displayBytes(total)}</dd></div>
      <div><dt>Available</dt><dd>{uncapped ? 'No fixed limit' : displayBytes(available)}</dd></div>
    </dl>
  )
}

export function displayBytes(value: bigint | null) {
  return value == null ? 'Unknown' : formatBytes(value)
}
