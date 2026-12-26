import type { Ref } from 'react'
import { AlertCircle, KeyRound } from 'lucide-react'
import { Bone, Lines, LoadingRegion } from '@/components/ui/skeleton'
import { Button } from '@/components/ui/button'
import { formatDate } from '@/lib/api'
import type { ApiKey } from './api-keys'

function keyStatus(key: ApiKey) {
  if (Boolean(key.revokedAt) || key.status === 'revoked') return 'Revoked'
  if (key.expiresAt !== null && Date.parse(key.expiresAt) <= Date.now()) return 'Expired'
  return key.status === 'active' ? 'Active' : 'Inactive'
}

function KeyTime({ value, fallback }: { value: string | null; fallback?: string }) {
  return value === null || value === '' ? fallback : <time dateTime={value}>{formatDate(value)}</time>
}

function KeyRow({ apiKey, onRevoke }: { apiKey: ApiKey; onRevoke: (key: ApiKey) => void }) {
  const status = keyStatus(apiKey)
  return (
    <li className="api-key-row">
      <span className="api-key-icon"><KeyRound size={17} aria-hidden="true" /></span>
      <div className="min-w-0">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <h3 className="min-w-0 font-semibold wrap-anywhere">{apiKey.name}</h3>
          <span className="api-key-status" data-active={status === 'Active'}>{status}</span>
        </div>
        <dl className="api-key-facts">
          <div><dt>Prefix</dt><dd><code>{apiKey.keyPrefix}…</code></dd></div>
          <div><dt>Scope</dt><dd><code>{apiKey.scopes.join(', ') || 'None'}</code></dd></div>
          <div><dt>Created</dt><dd><KeyTime value={apiKey.createdAt} /></dd></div>
          <div><dt>Last used</dt><dd><KeyTime value={apiKey.lastUsedAt} fallback="Never" /></dd></div>
          {Boolean(apiKey.expiresAt) && <div><dt>Expires</dt><dd><KeyTime value={apiKey.expiresAt} /></dd></div>}
        </dl>
      </div>
      {status !== 'Revoked' && <Button size="sm" variant="danger" className="api-key-row-action" type="button" aria-label={`Revoke ${apiKey.name}`} onClick={() => onRevoke(apiKey)}>Revoke</Button>}
    </li>
  )
}

const keyFactsSkeletonCount = 4

function KeyListLoading() {
  return (
    <LoadingRegion label="Loading API keys…" className="api-key-list">
      {['first', 'second'].map(row => <div className="api-key-row" key={row}>
        <Bone w={36} h={36} />
        <div><Bone w="67%" h={21} /><div className="api-key-facts">{Array.from({ length: keyFactsSkeletonCount }, (_unused, index) => <Lines key={index} />)}</div></div>
        <Bone className="api-key-row-action" w={72} h={36} />
      </div>)}
    </LoadingRegion>
  )
}

type ListProps = {
  keys: ApiKey[] | null; loading: boolean; error: boolean; reload: () => void
  heading: Ref<HTMLHeadingElement>; revocationStatus: string; onRevoke: (key: ApiKey) => void
}

export function ApiKeyList({ keys, loading, error, reload, heading, revocationStatus, onRevoke }: ListProps) {
  const activeCount = keys?.filter((key) => keyStatus(key) === 'Active').length
  return (
    <section className="min-w-0" aria-labelledby="api-key-list-title" aria-busy={loading}>
      <div className="api-section-heading">
        <h2 id="api-key-list-title" tabIndex={-1} ref={heading}>Your keys</h2>
        {activeCount !== undefined && <p className="text-xs text-dim">{activeCount} active</p>}
      </div>
      <p className="mt-1 text-sm text-dim">Upload only. Keys can’t read or manage your files.</p>
      <p className="sr-only" role="status">{revocationStatus}</p>
      {loading && keys === null && <KeyListLoading />}
      {error && (
        <div className="api-key-state grid justify-items-start gap-3">
          <p className="flex items-center gap-2 text-danger" role="alert"><AlertCircle size={17} aria-hidden="true" />Could not load API keys.</p>
          <Button type="button" size="sm" variant="outline" onClick={reload}>Try again</Button>
        </div>
      )}
      {keys?.length === 0 && (
        <div className="api-key-state api-key-empty grid justify-items-center gap-2 text-center">
          <span className="api-key-icon mb-1"><KeyRound size={19} aria-hidden="true" /></span>
          <p className="font-semibold">No API keys yet</p>
          <p className="text-sm text-dim">Create a key to upload files from outside 9Drive.</p>
        </div>
      )}
      {keys !== null && keys.length > 0 && (
        <ul className="api-key-list">
          {keys.map((key) => <KeyRow key={key.id} apiKey={key} onRevoke={onRevoke} />)}
        </ul>
      )}
    </section>
  )
}
