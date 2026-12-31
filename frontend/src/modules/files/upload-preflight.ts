import { uploadApiFetch } from '@/lib/upload-request'
import { createUploadHasher } from './content-hash'
import type { UploadContentHash as ContentHash } from './content-hash-core'

export type DuplicateRow = {
  index: number
  kind: 'batch' | 'queued' | 'original' | 'current' | 'pending'
  name: string
  fileId?: string
  folderId?: string | null
  folderName?: string | null
  uploadedAt?: string
  compressed?: boolean
}

type DuplicateMatch = Required<Omit<DuplicateRow, 'index' | 'kind'>> & {
  sha256: string
  kind: Exclude<DuplicateRow['kind'], 'batch' | 'queued'>
}

const MAX_DUPLICATE_LOOKUP_FILES = 100
type Match = Omit<DuplicateRow, 'index'>
type Entry = { file: File; hash: ContentHash }

async function lookupDuplicates(files: ContentHash[], { signal, matches: byDigest }: { signal: AbortSignal; matches: Map<string, Match> }) {
  const { matches } = await uploadApiFetch<{ matches: DuplicateMatch[] }>('/uploads/duplicates', {
    method: 'POST', signal, body: JSON.stringify({ files }),
  })
  signal.throwIfAborted()
  for (const { sha256, ...match } of matches) byDigest.set(sha256, match)
}

function createLookupPipeline(signal: AbortSignal) {
  const abort = new AbortController()
  const pipelineSignal = AbortSignal.any([signal, abort.signal])
  const matches = new Map<string, Match>()
  let buffer: ContentHash[] = []
  let inFlight: Promise<void> | undefined

  async function flush() {
    await inFlight
    pipelineSignal.throwIfAborted()
    if (buffer.length === 0) return
    inFlight = lookupDuplicates(buffer, { signal: pipelineSignal, matches }).catch(error => abort.abort(error))
    buffer = []
  }

  return {
    signal: pipelineSignal,
    enqueue(hash: ContentHash) {
      buffer.push(hash)
      // WHY: Start the first lookup immediately. Then buffer at most one batch while it runs.
      if (!inFlight || buffer.length === MAX_DUPLICATE_LOOKUP_FILES) return flush()
      return undefined
    },
    async collect() {
      await flush()
      await inFlight
      pipelineSignal.throwIfAborted()
      return matches
    },
    close: () => abort.abort(),
  }
}

function duplicateRows(entries: Entry[], { matches, queued }: { matches: Map<string, Match>; queued: Map<string, string> }) {
  const firstNames = new Map<string, string>()
  const rows: DuplicateRow[] = []
  entries.forEach(({ file, hash }, index) => {
    const firstName = firstNames.get(hash.sha256)
    if (firstName === undefined) firstNames.set(hash.sha256, file.name)
    else rows.push({ index, kind: 'batch', name: firstName })

    const match = matches.get(hash.sha256)
    if (match) rows.push({ ...match, index })
    const queuedName = queued.get(hash.sha256)
    if (queuedName !== undefined) rows.push({ index, kind: 'queued', name: queuedName })
  })
  return rows
}

export async function checkUploadFiles({ files, signal, onChecked, findPendingMatch }: {
  files: File[]
  signal: AbortSignal
  onChecked: (count: number) => void
  findPendingMatch: (digest: string) => string | undefined
}) {
  const entries: Entry[] = []
  const seen = new Set<string>()
  const queued = new Map<string, string>()
  const pipeline = createLookupPipeline(signal)
  const hasher = createUploadHasher(pipeline.signal)
  try {
    for (const file of files) {
      const hash = await hasher.hash(file)
      pipeline.signal.throwIfAborted()
      entries.push({ file, hash })
      onChecked(entries.length)
      if (seen.has(hash.sha256)) continue
      seen.add(hash.sha256)
      const pendingName = findPendingMatch(hash.sha256)
      if (pendingName !== undefined) queued.set(hash.sha256, pendingName)
      await pipeline.enqueue(hash)
    }
    return { entries, rows: duplicateRows(entries, { matches: await pipeline.collect(), queued }) }
  } finally {
    pipeline.close()
    hasher.close()
  }
}

export function selectUploads({ entries, rows }: Awaited<ReturnType<typeof checkUploadFiles>>, included?: number[]) {
  if (rows.length > 0 && included === undefined) throw new Error('Confirm upload matches before selecting duplicate files')
  const selected = included === undefined ? undefined : new Set(included)
  const allowed = new Set(rows.filter(row => selected?.has(row.index)).map(row => row.index))
  const repeated = new Set(rows.filter(row => row.kind === 'batch' && selected?.has(row.index)).map(row => row.index))
  // WHY: Explicitly included batch copies can reach admission before the first copy.
  const allowedDigests = new Set(entries.filter((_entry, index) => repeated.has(index)).map(({ hash }) => hash.sha256))
  const files: File[] = []
  const identities: { sha256: string; allowDuplicate: boolean }[] = []
  entries.forEach(({ file, hash }, index) => {
    if (selected && !selected.has(index)) return
    files.push(file)
    identities.push({ sha256: hash.sha256, allowDuplicate: allowed.has(index) || allowedDigests.has(hash.sha256) })
  })
  return { files, identities }
}
