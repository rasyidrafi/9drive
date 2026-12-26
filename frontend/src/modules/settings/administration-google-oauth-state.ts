import { useEffect, useState, type FormEvent } from 'react'
import { apiFetch } from '@/lib/api'
import { errorMessage, type Feedback } from '@/modules/storage/storage-feedback'

export type GoogleConfig = { exists: boolean; clientId?: string; redirectUri?: string; hasSecret?: boolean; defaultRedirectUri: string }

export function useGoogleConfig(onAvailability: (configured: boolean | 'unknown') => void) {
  const [config, setConfig] = useState<GoogleConfig | null>(null)
  const [clientId, setClientId] = useState('')
  const [redirect, setRedirect] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [readError, setReadError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    void apiFetch<GoogleConfig>('/system/google-config', { signal: controller.signal }).then((data) => {
      if (controller.signal.aborted) return
      setConfig(data)
      setClientId(data.clientId ?? '')
      setRedirect(data.redirectUri ?? '')
      onAvailability(data.exists)
    }).catch((reason) => {
      if (!controller.signal.aborted) {
        onAvailability('unknown')
        setReadError(errorMessage(reason, 'Could not load Google OAuth settings.'))
      }
    })
    return () => controller.abort()
  }, [attempt, onAvailability])

  function retry() {
    setReadError('')
    setAttempt((value) => value + 1)
  }

  return { config, setConfig, clientId, setClientId, redirect, setRedirect, readError, retry }
}

export function useGoogleCredentialSave({ config, setConfig, clientId, redirect, onAvailability, notify }: {
  config: GoogleConfig | null
  setConfig: (next: GoogleConfig) => void
  clientId: string
  redirect: string
  onAvailability: (configured: boolean | 'unknown') => void
  notify: (message: string) => void
}) {
  const [secret, setSecret] = useState('')
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [saving, setSaving] = useState(false)

  async function save(event: FormEvent) {
    event.preventDefault()
    if (config === null || saving) return
    if (clientId.trim() === '' || (config.hasSecret !== true && secret.trim() === '')) {
      setFeedback({ text: 'Enter a client ID and a client secret for the first setup.', error: true })
      return
    }
    setSaving(true)
    setFeedback(null)
    try {
      const trimmedSecret = secret.trim()
      const trimmedRedirect = redirect.trim()
      await apiFetch('/system/google-config', {
        method: 'POST',
        body: JSON.stringify({
          clientId: clientId.trim(),
          clientSecret: trimmedSecret === '' ? undefined : trimmedSecret,
          redirectUri: trimmedRedirect === '' ? config.defaultRedirectUri : trimmedRedirect,
        }),
      })
      setConfig({ ...config, exists: true, hasSecret: true })
      setSecret('')
      onAvailability(true)
      notify('Credentials saved')
    } catch (reason) {
      setFeedback({ text: errorMessage(reason, 'Could not save Google OAuth settings.'), error: true })
    } finally {
      setSaving(false)
    }
  }

  return { secret, setSecret, feedback, saving, save }
}
