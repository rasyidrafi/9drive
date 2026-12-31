import { Select } from '@/components/ui/select'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { StorageNotice } from '@/modules/storage/storage-ui'
import type { useS3Connection } from './administration-settings-storage-state'

export function S3ConnectDialog({ s3 }: { s3: ReturnType<typeof useS3Connection> }) {
  return <Dialog open={s3.open} busy={s3.connecting} title="Connect S3 storage" className="storage-dialog max-w-xl" onClose={s3.close}>
    <form className="storage-stack" onSubmit={(event) => void s3.connect(event)}>
      <fieldset disabled={s3.connecting} className="storage-stack">
        <label className="storage-field">Display name<Input value={s3.form.name} onChange={(event) => s3.change('name', event.target.value)} maxLength={191} required /></label>
        <div className="storage-columns">
          <label className="storage-field">Bucket<Input value={s3.form.bucket} onChange={(event) => s3.change('bucket', event.target.value)} maxLength={191} required spellCheck={false} /></label>
          <label className="storage-field">Region<Input value={s3.form.region} onChange={(event) => s3.change('region', event.target.value)} maxLength={191} required spellCheck={false} /></label>
        </div>
        <label className="storage-field">Endpoint URL (optional)<Input type="url" value={s3.form.endpoint} onChange={(event) => s3.change('endpoint', event.target.value)} spellCheck={false} placeholder="https://…" /></label>
        <div className="storage-columns">
          <label className="storage-field">Access key ID<Input value={s3.form.accessKeyId} onChange={(event) => s3.change('accessKeyId', event.target.value)} autoComplete="off" spellCheck={false} required /></label>
          <label className="storage-field">Secret access key<Input type="password" value={s3.form.secretAccessKey} onChange={(event) => s3.change('secretAccessKey', event.target.value)} autoComplete="new-password" required /></label>
        </div>
        <label className="storage-field">Quota in bytes (optional)<Input inputMode="numeric" pattern="[0-9]+" maxLength={19} value={s3.form.quotaBytes} aria-describedby="s3-quota-hint" onChange={(event) => s3.change('quotaBytes', event.target.value)} /><span className="storage-meta" id="s3-quota-hint">Leave blank for no 9Drive cap. Your provider’s limits still apply.</span></label>
        <label className="storage-check"><input type="checkbox" checked={s3.form.forcePathStyle} onChange={(event) => s3.change('forcePathStyle', event.target.checked)} />Force path-style requests</label>
        <label htmlFor="s3-etag-mode" className="storage-field">ETag behavior<Select width="full" id="s3-etag-mode" value={s3.form.etagMode} onChange={(event) => s3.change('etagMode', event.target.value)} aria-describedby="s3-etag-hint">
          <option value="auto">Auto-detect (recommended)</option>
          <option value="strong">Strong ETags</option>
          <option value="dated">No reliable ETag (date + digest)</option>
        </Select><span className="storage-meta" id="s3-etag-hint">9Drive probes the bucket on connect; this choice overrides the probe. Generation checks stay digest-bound either way.</span></label>
      </fieldset>
      {s3.error !== '' && <StorageNotice feedback={{ text: s3.error, error: true }} />}
      <div className="storage-actions storage-actions--end"><Button type="button" variant="outline" onClick={s3.close} disabled={s3.connecting}>Cancel</Button><Button type="submit" loading={s3.connecting}>Connect S3</Button></div>
    </form>
  </Dialog>
}
