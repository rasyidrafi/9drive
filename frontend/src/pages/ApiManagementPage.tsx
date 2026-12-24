import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Bone, Lines, LoadingRegion } from '@/components/ui/skeleton'
import { AlertCircle, BookOpen, Clipboard, Eye, EyeOff, KeyRound, Plus, ShieldCheck } from 'lucide-react'
import { PageHeader } from '@/components/drive/PageHeader'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { API_URL, apiFetch, formatDate } from '@/lib/api'
import './api-management.css'

type ApiKey = {
  id: string
  name: string
  keyPrefix: string
  scopes: string[]
  status: string
  lastUsedAt: string | null
  expiresAt: string | null
  revokedAt: string | null
  createdAt: string
}

type KeyDialog = 'create' | 'secret' | 'revoke' | null

function keyStatus(key: ApiKey) {
  if (key.revokedAt || key.status === 'revoked') return 'Revoked'
  if (key.expiresAt && Date.parse(key.expiresAt) <= Date.now()) return 'Expired'
  return key.status === 'active' ? 'Active' : 'Inactive'
}

const uploadPath = `${API_URL.replace(/\/+$/, '')}/api/v1/uploads`
const uploadEndpoint = typeof window === 'undefined' ? uploadPath : new URL(uploadPath, window.location.origin).href
const shellEndpoint = `'${uploadEndpoint.replaceAll("'", "'\"'\"'")}'`

const curlExample = `# Save your key in NINE_DRIVE_API_KEY on this machine.
bytes=$(wc -c < hello.txt | tr -d '[:space:]')
metadata=$(printf '[{"fieldName":"file-0","fileName":"hello.txt","mimeType":"text/plain","sizeBytes":"%s"}]' "$bytes")
printf 'Authorization: Bearer %s\\n' "\${NINE_DRIVE_API_KEY:?Set your API key}" | \\
curl --fail-with-body ${shellEndpoint} --header @- \\
  --form-string "filesMeta=$metadata" \\
  -F 'file-0=@hello.txt;type=text/plain'`

const jsExample = `// Run locally with Node.js 20+; do not ship this key to a browser.
import { readFile } from 'node:fs/promises'

const key = process.env.NINE_DRIVE_API_KEY
if (!key) throw new Error('Set NINE_DRIVE_API_KEY')

const fileName = 'hello.txt'
const mimeType = 'text/plain'
const file = new Blob([await readFile(fileName)], { type: mimeType })
const form = new FormData()
form.append('filesMeta', JSON.stringify([
  { fieldName: 'file-0', fileName, mimeType, sizeBytes: String(file.size) },
]))
form.append('file-0', file, fileName)

const response = await fetch(${JSON.stringify(uploadEndpoint)}, {
  method: 'POST',
  headers: { Authorization: \`Bearer \${key}\` },
  body: form,
})
if (!response.ok) throw new Error(\`Upload failed (\${response.status})\`)`

export function ApiManagementPage() {
  const [apiKeys, setApiKeys] = useState<ApiKey[] | null>(null)
  const [loadingKeys, setLoadingKeys] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [loadVersion, setLoadVersion] = useState(0)
  const [dialog, setDialog] = useState<KeyDialog>(null)
  const [keyName, setKeyName] = useState('')
  const [secret, setSecret] = useState('')
  const [showSecret, setShowSecret] = useState(false)
  const [selectedKey, setSelectedKey] = useState<ApiKey | null>(null)
  const [dialogError, setDialogError] = useState('')
  const [copyStatus, setCopyStatus] = useState('')
  const [secretCopyStatus, setSecretCopyStatus] = useState('')
  const [revocationStatus, setRevocationStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const listHeading = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    const controller = new AbortController()
    apiFetch<{ apiKeys: ApiKey[] }>('/api-keys', { signal: controller.signal, cache: 'no-store' })
      .then(({ apiKeys }) => { if (!controller.signal.aborted) setApiKeys(apiKeys) })
      .catch(() => { if (!controller.signal.aborted) setLoadError(true) })
      .finally(() => { if (!controller.signal.aborted) setLoadingKeys(false) })
    return () => controller.abort()
  }, [loadVersion])

  useEffect(() => {
    if (revocationStatus) listHeading.current?.focus()
  }, [revocationStatus])

  function reloadKeys() {
    setLoadError(false)
    setLoadingKeys(true)
    setLoadVersion((version) => version + 1)
  }

  function closeDialog() {
    if (busy) return
    setDialog(null)
    setDialogError('')
    setKeyName('')
    setSecret('')
    setShowSecret(false)
    setSelectedKey(null)
    setSecretCopyStatus('')
  }

  async function createKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const name = keyName.trim()
    if (!name) {
      setDialogError('Enter a name for this API key.')
      return
    }

    setBusy(true)
    setDialogError('')
    try {
      const data = await apiFetch<{ apiKey: ApiKey; secret: string }>('/api-keys', {
        method: 'POST',
        body: JSON.stringify({ name }),
        cache: 'no-store',
      })
      setApiKeys((keys) => keys ? [data.apiKey, ...keys] : null)
      if (!apiKeys) reloadKeys()
      setSecretCopyStatus('')
      setSecret(data.secret)
      setKeyName('')
      setDialog('secret')
    } catch {
      setDialogError('Could not create the API key. Check your connection and try again.')
    } finally {
      setBusy(false)
    }
  }

  async function revokeKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selectedKey) return
    setBusy(true)
    setDialogError('')
    try {
      await apiFetch(`/api-keys/${encodeURIComponent(selectedKey.id)}`, { method: 'DELETE' })
      setApiKeys((keys) => keys?.map((key) => key.id === selectedKey.id ? { ...key, status: 'revoked' } : key) ?? null)
      setDialog(null)
      setSelectedKey(null)
      setRevocationStatus('API key revoked.')
    } catch {
      setDialogError('Could not revoke the API key. Check your connection and try again.')
    } finally {
      setBusy(false)
    }
  }

  async function copy(value: string, label: string, isSecret = false) {
    const announce = isSecret ? setSecretCopyStatus : setCopyStatus
    announce('')
    try {
      await navigator.clipboard.writeText(value)
      announce(`${label} copied.`)
    } catch {
      announce(isSecret ? 'Could not copy. Show the key to select and copy it manually.' : `Could not copy ${label.toLowerCase()}. Select the text to copy it manually.`)
    }
  }

  const activeCount = apiKeys?.filter((key) => keyStatus(key) === 'Active').length

  return (
    <>
      <PageHeader
        title="API keys"
        description="Allow scripts and external apps to upload files to your drive."
        actions={<Button type="button" disabled={loadingKeys} onClick={() => setDialog('create')}><Plus aria-hidden="true" />Create API key</Button>}
      />

      <div className="api-management-grid">
        <section className="min-w-0" aria-labelledby="api-key-list-title" aria-busy={loadingKeys}>
          <div className="api-section-heading">
            <h2 id="api-key-list-title" tabIndex={-1} ref={listHeading}>Your keys</h2>
            {activeCount !== undefined && <p className="text-xs text-dim">{activeCount} active</p>}
          </div>
          <p className="mt-1 text-sm text-dim">Upload only. Keys can’t read or manage your files.</p>

          <p className="sr-only" role="status">{revocationStatus}</p>
          {loadingKeys && !apiKeys && <LoadingRegion label="Loading API keys…" className="api-key-list">
            {[0, 1].map(i => <div className="api-key-row" key={i}>
              <Bone w={36} h={36} />
              <div><Bone w="67%" h={21} /><div className="api-key-facts">{[0, 1, 2, 3].map(j => <Lines key={j} />)}</div></div>
              <Bone className="api-key-row-action" w={72} h={36} />
            </div>)}
          </LoadingRegion>}
          {loadError && (
            <div className="api-key-state grid justify-items-start gap-3">
              <p className="flex items-center gap-2 text-danger" role="alert"><AlertCircle size={17} aria-hidden="true" />Could not load API keys.</p>
              <Button type="button" size="sm" variant="outline" onClick={reloadKeys}>Try again</Button>
            </div>
          )}
          {apiKeys?.length === 0 && (
            <div className="api-key-state api-key-empty grid justify-items-center gap-2 text-center">
              <span className="api-key-icon mb-1"><KeyRound size={19} aria-hidden="true" /></span>
              <p className="font-semibold">No API keys yet</p>
              <p className="text-sm text-dim">Create a key to upload files from outside 9Drive.</p>
            </div>
          )}
          {!!apiKeys?.length && (
            <ul className="api-key-list">
              {apiKeys.map((key) => {
                const status = keyStatus(key)
                return (
                  <li className="api-key-row" key={key.id}>
                    <span className="api-key-icon"><KeyRound size={17} aria-hidden="true" /></span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                        <h3 className="min-w-0 font-semibold wrap-anywhere">{key.name}</h3>
                        <span className="api-key-status" data-active={status === 'Active'}>{status}</span>
                      </div>
                      <dl className="api-key-facts">
                        <div><dt>Prefix</dt><dd><code>{key.keyPrefix}…</code></dd></div>
                        <div><dt>Scope</dt><dd><code>{key.scopes.join(', ') || 'None'}</code></dd></div>
                        <div><dt>Created</dt><dd><time dateTime={key.createdAt}>{formatDate(key.createdAt)}</time></dd></div>
                        <div><dt>Last used</dt><dd>{key.lastUsedAt ? <time dateTime={key.lastUsedAt}>{formatDate(key.lastUsedAt)}</time> : 'Never'}</dd></div>
                        {key.expiresAt && <div><dt>Expires</dt><dd><time dateTime={key.expiresAt}>{formatDate(key.expiresAt)}</time></dd></div>}
                      </dl>
                    </div>
                    {status !== 'Revoked' && (
                      <Button size="sm" variant="danger" className="api-key-row-action" type="button" aria-label={`Revoke ${key.name}`} onClick={() => {
                        setRevocationStatus('')
                        setSelectedKey(key)
                        setDialog('revoke')
                      }}>Revoke</Button>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </section>

        <Card className="api-reference" role="region" aria-labelledby="api-reference-title">
          <div className="api-section-heading api-reference-heading"><BookOpen size={17} aria-hidden="true" /><h2 id="api-reference-title">Upload API</h2></div>
          <p className="mt-1 text-sm text-dim">Multipart uploads use the same storage routing as uploads in My drive. Send <code>filesMeta</code> before the file fields.</p>
          <div className="api-reference-example">
            <div className="api-reference-caption">
              <h3>Endpoint</h3>
              <Button variant="outline" size="sm" type="button" aria-label="Copy endpoint URL" onClick={() => void copy(uploadEndpoint, 'Endpoint URL')}><Clipboard size={15} aria-hidden="true" />Copy</Button>
            </div>
            <p className="api-code wrap-anywhere"><code><strong className="text-accent">POST</strong> {uploadEndpoint}</code></p>
          </div>
          <div className="api-reference-example">
            <h3>Authorization</h3>
            <p className="api-code wrap-anywhere"><code>Authorization: Bearer &lt;your-api-key&gt;</code></p>
            <p className="text-sm text-dim">Keep the key in a server-side secret or a local environment variable. Don’t put it in browser code.</p>
          </div>
          {([['cURL', curlExample], ['JavaScript', jsExample]] as const).map(([label, example]) => (
            <div className="api-reference-example" key={label}>
              <div className="api-reference-caption">
                <h3>{label}</h3>
                <Button variant="outline" size="sm" type="button" aria-label={`Copy ${label} example`} onClick={() => void copy(example, `${label} example`)}><Clipboard size={15} aria-hidden="true" />Copy</Button>
              </div>
              <pre className="api-code" tabIndex={0} aria-label={`${label} upload example`}><code>{example}</code></pre>
            </div>
          ))}
          <p className="text-sm text-dim" role="status">{copyStatus}</p>
        </Card>
      </div>

      <Dialog
        open={dialog !== null}
        title={dialog === 'secret' ? 'Save your API key' : dialog === 'revoke' ? 'Revoke API key?' : 'Create API key'}
        description={dialog === 'secret'
          ? 'You won’t be able to see this key again after you close this dialog. Keep it somewhere secure.'
          : dialog === 'revoke'
            ? 'Apps using this key will no longer be able to upload. This can’t be undone.'
            : 'Choose a name that helps you tell which script or service uses this key.'}
        onClose={closeDialog}
      >
        {dialog === 'create' && (
          <form className="grid gap-4" aria-busy={busy} onSubmit={createKey}>
            <label className="grid gap-2 font-semibold">Key name
              <Input autoFocus required maxLength={191} disabled={busy} autoComplete="off" value={keyName} onChange={(event) => setKeyName(event.target.value)} />
            </label>
            {dialogError && <p className="text-sm text-danger" role="alert">{dialogError}</p>}
            <div className="api-dialog-actions">
              <Button variant="outline" type="button" disabled={busy} onClick={closeDialog}>Cancel</Button>
              <Button type="submit" disabled={busy}>{busy ? 'Creating…' : 'Create key'}</Button>
            </div>
          </form>
        )}
        {dialog === 'secret' && (
          <div className="grid gap-3">
            <div className="api-secret">
              <ShieldCheck size={18} aria-hidden="true" className="shrink-0 text-accent" />
              {showSecret ? <code className="min-w-0 select-all wrap-anywhere">{secret}</code> : <span className="text-dim">Key hidden</span>}
            </div>
            <div className="api-dialog-actions">
              <Button autoFocus variant="outline" type="button" onClick={() => setShowSecret((shown) => !shown)}>
                {showSecret ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}{showSecret ? 'Hide key' : 'Show key'}
              </Button>
              <Button type="button" onClick={() => void copy(secret, 'API key', true)}><Clipboard size={16} aria-hidden="true" />Copy key</Button>
              <Button variant="ghost" type="button" onClick={closeDialog}>Done</Button>
            </div>
            <p role="status" className="text-sm text-dim">{secretCopyStatus}</p>
          </div>
        )}
        {dialog === 'revoke' && selectedKey && (
          <form className="grid gap-4" aria-busy={busy} onSubmit={revokeKey}>
            <p className="api-code font-semibold wrap-anywhere">{selectedKey.name}</p>
            {dialogError && <p className="text-sm text-danger" role="alert">{dialogError}</p>}
            <div className="api-dialog-actions">
              <Button autoFocus variant="outline" type="button" disabled={busy} onClick={closeDialog}>Cancel</Button>
              <Button variant="danger" type="submit" disabled={busy}>{busy ? 'Revoking…' : 'Revoke key'}</Button>
            </div>
          </form>
        )}
      </Dialog>
    </>
  )
}
