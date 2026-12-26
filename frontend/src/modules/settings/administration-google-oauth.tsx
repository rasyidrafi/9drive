import { useEffect, useState, type FormEvent } from 'react'
import { apiFetch } from '@/lib/api'
import { errorMessage, type Feedback } from '@/modules/storage/storage-feedback'
import { useToast } from '@/components/ui/toast'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SettingsDetailHeader } from './detail'
import { StorageNotice } from '@/modules/storage/storage-ui'

type GoogleConfig = {
  exists: boolean
  clientId?: string
  redirectUri?: string
  hasSecret?: boolean
  defaultRedirectUri: string
}

function useGoogleConfig(onAvailability: (configured: boolean | 'unknown') => void) {
  const [config, setConfig] = useState<GoogleConfig | null>(null)
  const [clientId, setClientId] = useState('')
  const [redirect, setRedirect] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [readError, setReadError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    void apiFetch<GoogleConfig>('/system/google-config', { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return
        setConfig(data)
        setClientId(data.clientId ?? '')
        setRedirect(data.redirectUri ?? '')
        onAvailability(data.exists)
      })
      .catch((reason) => {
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

function GoogleOAuthLoading() {
  return (
    <LoadingRegion label="Loading Google configuration…" className="storage-stack">
      <Bone w={150} h={20} />
      <div className="storage-columns">
        {['client-id', 'client-secret'].map((field) => (
          <div key={field} className="storage-field">
            <Bone w={94} h={21} />
            <Bone h={40} />
          </div>
        ))}
      </div>
      <div className="storage-field">
        <Bone w={156} h={21} />
        <Bone h={40} />
      </div>
      <Bone w={144} h={40} className="justify-self-end" />
    </LoadingRegion>
  )
}

function GoogleOAuthGuide({
  redirect,
  defaultRedirectUri,
}: {
  redirect: string
  defaultRedirectUri: string
}) {
  return (
    <details className="storage-meta">
      <summary className="font-semibold text-ink">Google setup guide</summary>
      <ol className="mt-2 list-decimal space-y-1 pl-5">
        <li>
          Open the{' '}
          <a
            href="https://console.cloud.google.com"
            target="_blank"
            rel="noreferrer"
            className="storage-link"
          >
            Google Cloud Console
          </a>{' '}
          and enable the Google Drive API.
        </li>
        <li>
          Under APIs &amp; Services → Credentials, create an OAuth client ID for a web application.
        </li>
        <li>
          Under Authorized redirect URIs, enter this exact URL: <br />
          <code>{redirect.trim() === '' ? defaultRedirectUri : redirect.trim()}</code>
        </li>
        <li>Copy the client ID and secret into the form and save.</li>
      </ol>
    </details>
  )
}

export function GoogleOAuthSettings({
  onAvailability,
}: {
  onAvailability: (configured: boolean | 'unknown') => void
}) {
  const { notify, toast } = useToast()
  const { config, setConfig, clientId, setClientId, redirect, setRedirect, readError, retry } =
    useGoogleConfig(onAvailability)
  const [secret, setSecret] = useState('')
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [saving, setSaving] = useState(false)

  async function save(event: FormEvent) {
    event.preventDefault()
    if (config === null || saving) return
    if (clientId.trim() === '' || (config.hasSecret !== true && secret.trim() === '')) {
      setFeedback({
        text: 'Enter a client ID and a client secret for the first setup.',
        error: true,
      })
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
      setFeedback({
        text: errorMessage(reason, 'Could not save Google OAuth settings.'),
        error: true,
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="storage-stack" id="google-oauth">
      {toast}
      <SettingsDetailHeader
        title="Google OAuth credentials"
        description="Enables Google sign-in and Drive for all users."
      />
      {readError !== '' ? (
        <div className="storage-row">
          <StorageNotice feedback={{ text: readError, error: true }} />
          <Button type="button" variant="outline" size="sm" onClick={retry}>
            Retry Google settings
          </Button>
        </div>
      ) : config === null ? (
        <GoogleOAuthLoading />
      ) : (
        <>
          <GoogleOAuthGuide redirect={redirect} defaultRedirectUri={config.defaultRedirectUri} />
          <form onSubmit={(event) => void save(event)} className="storage-stack" autoComplete="off">
            <fieldset disabled={saving} className="storage-stack">
              <div className="storage-columns">
                <label className="storage-field">
                  Client ID
                  <Input
                    value={clientId}
                    onChange={(event) => setClientId(event.target.value)}
                    spellCheck={false}
                    required
                  />
                </label>
                <label className="storage-field">
                  Client secret
                  <Input
                    type="password"
                    value={secret}
                    autoComplete="new-password"
                    onChange={(event) => setSecret(event.target.value)}
                    aria-describedby={config.hasSecret === true ? 'oauth-secret-hint' : undefined}
                    required={config.hasSecret !== true}
                  />
                  {config.hasSecret === true && (
                    <span className="storage-meta" id="oauth-secret-hint">
                      Leave blank to keep the saved secret.
                    </span>
                  )}
                </label>
              </div>
              <label className="storage-field">
                Redirect URI (optional)
                <Input
                  type="url"
                  placeholder={config.defaultRedirectUri}
                  value={redirect}
                  onChange={(event) => setRedirect(event.target.value)}
                  spellCheck={false}
                />
              </label>
            </fieldset>
            <StorageNotice feedback={feedback} />
            <div className="storage-actions storage-actions--end">
              <Button type="submit" disabled={saving}>
                {saving ? 'Saving…' : 'Save credentials'}
              </Button>
            </div>
          </form>
        </>
      )}
    </div>
  )
}
