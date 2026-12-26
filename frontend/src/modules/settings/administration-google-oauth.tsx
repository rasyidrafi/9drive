import type { FormEvent } from 'react'
import { useToast } from '@/components/ui/toast'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SettingsDetailHeader } from './detail'
import type { Feedback } from '@/modules/storage/storage-feedback'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { useGoogleConfig, useGoogleCredentialSave, type GoogleConfig } from './administration-google-oauth-state'

function GoogleOAuthLoading() {
  return <LoadingRegion label="Loading Google configuration…" className="storage-stack">
    <Bone w={150} h={20} />
    <div className="storage-columns">{['client-id', 'client-secret'].map(field => <div key={field} className="storage-field"><Bone w={94} h={21} /><Bone h={40} /></div>)}</div>
    <div className="storage-field"><Bone w={156} h={21} /><Bone h={40} /></div>
    <Bone w={144} h={40} className="justify-self-end" />
  </LoadingRegion>
}

function GoogleOAuthGuide({ redirect, defaultRedirectUri }: { redirect: string; defaultRedirectUri: string }) {
  return <details className="storage-meta">
    <summary className="font-semibold text-ink">Google setup guide</summary>
    <ol className="mt-2 list-decimal space-y-1 pl-5">
      <li>Open the <a href="https://console.cloud.google.com" target="_blank" rel="noreferrer" className="storage-link">Google Cloud Console</a> and enable the Google Drive API.</li>
      <li>Under APIs &amp; Services → Credentials, create an OAuth client ID for a web application.</li>
      <li>Under Authorized redirect URIs, enter this exact URL: <br /><code>{redirect.trim() === '' ? defaultRedirectUri : redirect.trim()}</code></li>
      <li>Copy the client ID and secret into the form and save.</li>
    </ol>
  </details>
}

function GoogleOAuthForm({ config, clientId, setClientId, redirect, setRedirect, secret, setSecret, saving, feedback, save }: {
  config: GoogleConfig
  clientId: string
  setClientId: (value: string) => void
  redirect: string
  setRedirect: (value: string) => void
  secret: string
  setSecret: (value: string) => void
  saving: boolean
  feedback: Feedback | null
  save: (event: FormEvent) => Promise<void>
}) {
  return <>
    <GoogleOAuthGuide redirect={redirect} defaultRedirectUri={config.defaultRedirectUri} />
    <form onSubmit={event => void save(event)} className="storage-stack" autoComplete="off">
      <fieldset disabled={saving} className="storage-stack">
        <div className="storage-columns">
          <label className="storage-field">Client ID<Input value={clientId} onChange={(event) => setClientId(event.target.value)} spellCheck={false} required /></label>
          <label className="storage-field">Client secret<Input type="password" value={secret} autoComplete="new-password" onChange={(event) => setSecret(event.target.value)} aria-describedby={config.hasSecret === true ? 'oauth-secret-hint' : undefined} required={config.hasSecret !== true} />
            {config.hasSecret === true && <span className="storage-meta" id="oauth-secret-hint">Leave blank to keep the saved secret.</span>}
          </label>
        </div>
        <label className="storage-field">Redirect URI (optional)<Input type="url" placeholder={config.defaultRedirectUri} value={redirect} onChange={(event) => setRedirect(event.target.value)} spellCheck={false} /></label>
      </fieldset>
      <StorageNotice feedback={feedback} />
      <div className="storage-actions storage-actions--end"><Button type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save credentials'}</Button></div>
    </form>
  </>
}

export function GoogleOAuthSettings({ onAvailability }: { onAvailability: (configured: boolean | 'unknown') => void }) {
  const { notify, toast } = useToast()
  const configState = useGoogleConfig(onAvailability)
  const saveState = useGoogleCredentialSave({ config: configState.config, setConfig: configState.setConfig, clientId: configState.clientId, redirect: configState.redirect, onAvailability, notify })
  return <div className="storage-stack" id="google-oauth">
    {toast}
    <SettingsDetailHeader title="Google OAuth credentials" description="Enables Google sign-in and Drive for all users." />
    {configState.readError !== '' ? (
      <div className="storage-row"><StorageNotice feedback={{ text: configState.readError, error: true }} /><Button type="button" variant="outline" size="sm" onClick={configState.retry}>Retry Google settings</Button></div>
    ) : configState.config === null ? <GoogleOAuthLoading /> : (
      <GoogleOAuthForm config={configState.config} clientId={configState.clientId} setClientId={configState.setClientId}
        redirect={configState.redirect} setRedirect={configState.setRedirect} secret={saveState.secret} setSecret={saveState.setSecret}
        saving={saveState.saving} feedback={saveState.feedback} save={saveState.save} />
    )}
  </div>
}
