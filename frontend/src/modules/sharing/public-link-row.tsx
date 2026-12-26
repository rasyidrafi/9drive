import { ExternalLink, Link2, Link2Off } from 'lucide-react'
import { ResourceLabel } from '@/components/drive/ResourceUI'
import { Button } from '@/components/ui/button'
import { formatBytes, formatDate } from '@/lib/api'

export type Share = {
  id: string
  url: string | null
  createdAt: string
  expiresAt: string | null
  file: { id: string; name: string; mimeType: string; sizeBytes: string }
}

type CopyLink = (url: string) => Promise<void>

export function PublicLinkRow({
  share,
  onCopy,
  onRevoke,
}: {
  share: Share
  onCopy: CopyLink
  onRevoke: () => void
}) {
  const { url, file, expiresAt, createdAt } = share
  const hasUrl = url !== null && url !== ''
  const date =
    expiresAt !== null && expiresAt !== ''
      ? `Expires ${formatDate(expiresAt)}`
      : `Shared ${formatDate(createdAt)}`
  return (
    <li className="folio-resource-row">
      <ResourceLabel name={file.name} mimeType={file.mimeType}>
        {formatBytes(file.sizeBytes)} · {date}
        {!hasUrl && ' · Link address unavailable'}
      </ResourceLabel>
      <div className="folio-resource-actions">
        {hasUrl && <LinkAddressActions url={url} name={file.name} onCopy={onCopy} />}
        <Button
          type="button"
          size="sm"
          variant="danger"
          aria-label={`Turn off public links for ${file.name}`}
          onClick={onRevoke}
        >
          <Link2Off size={16} aria-hidden="true" />
          Turn off
        </Button>
      </div>
    </li>
  )
}

function LinkAddressActions({
  url,
  name,
  onCopy,
}: {
  url: string
  name: string
  onCopy: CopyLink
}) {
  return (
    <>
      <a
        className="inline-flex h-9 items-center gap-2 rounded-[10px] px-3 text-sm font-semibold hover:bg-inset"
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`Open public link for ${name} (new tab)`}
      >
        <ExternalLink size={16} aria-hidden="true" />
        Open
      </a>
      <Button
        type="button"
        size="sm"
        variant="outline"
        aria-label={`Copy public link for ${name}`}
        onClick={() => void onCopy(url)}
      >
        <Link2 size={16} aria-hidden="true" />
        Copy link
      </Button>
    </>
  )
}
