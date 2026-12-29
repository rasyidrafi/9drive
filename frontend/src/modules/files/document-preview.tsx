import { useEffect, useMemo, useState } from 'react'
import { Dialog } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { createLatestDriveRequest } from '@/lib/drive-listing'
import { requestPreviewAccess } from '@/lib/media-access'
import { officeViewerUrl, type PreviewKind } from '@/lib/preview'
import type { FileItem } from '@/data/drive-data'
import { FileAvailabilityState, useFileAvailability } from '@/components/drive/file-availability'

type DocumentPreviewProps = {
  previewFile: FileItem | undefined
  selectedKind: PreviewKind | null
  onClose: () => void
}

type DocumentSource = { result?: PreviewResult; name: string; kind: 'document' | 'office' }
type PreviewResult = { url: string } | { error: string }

function useDocumentAccess({ fileId, kind, generation }: {
  fileId?: string; kind: PreviewKind | null; generation: number
}) {
  const scope = useMemo(() => ({ fileId, kind, generation }), [fileId, kind, generation])
  const [result, setResult] = useState<{ scope: typeof scope; value: PreviewResult }>()
  useEffect(() => {
    if (fileId === undefined || fileId === '') return
    const request = createLatestDriveRequest()
    void request.run({
      load: (signal) => requestPreviewAccess(fileId, { signal }),
      onSuccess: ({ url }) => setResult({ scope, value: { url } }),
      onError: (error) => setResult({ scope,
        value: { error: error instanceof Error ? error.message : 'Failed to load preview' } }),
    })
    return request.cancel
  }, [fileId, scope])
  return result?.scope === scope ? result.value : undefined
}

function PreviewFrame({ name, kind, result }: DocumentSource) {
  if (!result) return <Skeleton variant="preview" label="Loading preview…" />
  if ('error' in result)
    return (
      <div role="alert" className="p-6 text-center text-sm text-red-600">
        {result.error}
      </div>
    )
  const url = new URL(result.url, window.location.href).href
  const className = 'h-full w-full border-0 bg-white'
  if (kind === 'office') return <OfficeFrame name={name} url={officeViewerUrl(url)} />
  // WHY: A sandboxed iframe disables Chrome's native PDF viewer. Keep provider range requests intact.
  return (
    <object title={name} className={className} type="application/pdf" data={url}>
      <a href={url} target="_blank" rel="noopener noreferrer">Open PDF</a>
    </object>
  )
}

function OfficeFrame({ name, url }: { name: string; url: string }) {
  return (
    <div className="flex h-full w-full flex-col bg-white">
      <iframe title={name} className="min-h-0 w-full flex-1 border-0" src={url}
        sandbox="allow-scripts" referrerPolicy="no-referrer" />
      <a className="self-center p-2 text-sm underline" href={url} target="_blank" rel="noopener noreferrer">
        Open in Office viewer
      </a>
    </div>
  )
}

export function DocumentPreview({ previewFile, selectedKind, onClose }: DocumentPreviewProps) {
  return (
    <Dialog
      open={previewFile !== undefined}
      title="File Preview"
      description={previewFile?.name ?? ''}
      onClose={onClose}
      className="overflow-hidden sm:max-w-[95vw] xl:max-w-[1400px]"
    >
      <div className="flex h-[72dvh] w-full items-center justify-center overflow-hidden rounded-xl border border-slate-200 bg-slate-50 sm:h-[80vh]">
        {previewFile && <AvailableDocument key={previewFile.id} file={previewFile} kind={selectedKind} />}
      </div>
    </Dialog>
  )
}

function AvailableDocument({ file, kind }: { file: FileItem; kind: PreviewKind | null }) {
  const availability = useFileAvailability(file.id)
  const supported = kind === 'office' || kind === 'document'
  const checking = availability.status === 'loading' || availability.status === 'available'
  const result = useDocumentAccess({ fileId: supported && checking ? file.id : undefined, kind, generation: availability.generation })
  if (availability.status !== 'available') return <FileAvailabilityState {...availability} />
  if (supported) return <PreviewFrame key={kind} result={result} kind={kind} name={file.name} />
  return <div className="p-6 text-center text-sm text-slate-500">Preview not available for this file type. Use Download instead.</div>
}
