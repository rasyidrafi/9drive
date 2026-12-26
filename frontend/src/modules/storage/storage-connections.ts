import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { createLatestDriveRequest } from '@/lib/drive-listing'
import type { ConnectedAccount } from './metrics'
import { errorMessage, type Feedback } from './storage-feedback'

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
    return request.run({
      load: (signal) =>
        apiFetch<{ accounts: ConnectedAccount[] }>('/connected-accounts', { signal }),
      onSuccess: (data) => {
        setAccounts(data.accounts)
        setError('')
        setLoading(false)
      },
      onError: (reason) => {
        setError(errorMessage(reason, 'Could not load connected storage.'))
        setLoading(false)
      },
    })
  }, [request])

  useEffect(() => {
    const onStorageChanged = () => {
      void refresh()
    }
    onStorageChanged()
    window.addEventListener('9drive:storage-changed', onStorageChanged)
    return () => {
      window.removeEventListener('9drive:storage-changed', onStorageChanged)
      request.cancel()
    }
  }, [refresh, request])

  return { accounts, loading, error, refresh }
}

type ReportConnection = (feedback: Feedback | null) => void

function useConnectionPopup(report: ReportConnection) {
  const popupRef = useRef<Window | null>(null)
  useEffect(() => {
    function onMessage(event: MessageEvent<unknown>) {
      if (
        !popupRef.current ||
        event.origin !== window.location.origin ||
        event.source !== popupRef.current
      )
        return
      const { data } = event
      if (
        typeof data !== 'object' ||
        data === null ||
        !('type' in data) ||
        data.type !== 'GOOGLE_CONNECTED'
      )
        return
      popupRef.current = null
      if ('status' in data && data.status === 'success') {
        report({ text: 'Google Drive connected.' })
        storageChanged()
      } else {
        report({ text: 'Google Drive could not be connected. Please try again.', error: true })
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [report])

  return popupRef
}

function preparePopup(popup: Window) {
  popup.document.title = 'Connecting to Google Drive'
  const body = popup.document.querySelector('body')
  if (body) body.textContent = 'Opening Google Drive…'
}

async function navigateToGoogle(popup: Window | null, signal: AbortSignal) {
  if (popup) preparePopup(popup)
  const { url } = await apiFetch<{ url: string }>('/connected-accounts/google/connect-url', {
    signal,
  })
  if (signal.aborted) return
  if (!popup) window.location.assign(url)
  else if (!popup.closed) popup.location.assign(url)
}

export function useGoogleStorageConnect(report: ReportConnection) {
  const [connecting, setConnecting] = useState(false)
  const popupRef = useConnectionPopup(report)
  const pending = useRef<AbortController | null>(null)

  useEffect(
    () => () => {
      if (pending.current === null) return
      pending.current.abort()
      popupRef.current?.close()
    },
    [popupRef],
  )

  async function connect() {
    if (pending.current !== null) return
    if (popupRef.current && !popupRef.current.closed) {
      popupRef.current.focus()
      return
    }
    report(null)
    const controller = new AbortController()
    pending.current = controller
    setConnecting(true)
    let popup: Window | null = null
    try {
      popup = window.open('', '_blank', 'width=540,height=720')
      popupRef.current = popup
      await navigateToGoogle(popup, controller.signal)
    } catch (error) {
      if (controller.signal.aborted) return
      popup?.close()
      popupRef.current = null
      report({
        text: errorMessage(error, 'Could not start the Google Drive connection.'),
        error: true,
      })
    } finally {
      pending.current = null
      setConnecting(false)
    }
  }

  return { connect, connecting }
}
