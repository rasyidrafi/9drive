import { apiFetch } from '@/lib/api'
import { createUploadHasher } from './content-hash'
import type { UploadContentHash as ContentHash } from './content-hash-core'

export type DuplicateRow = {
  index: number
  kind: 'batch' | 'original' | 'current' | 'pending' | 'similar'
  name: string
  fileId?: string
  folderId?: string | null
  folderName?: string | null
  uploadedAt?: string
  compressed?: boolean
}

type DuplicateMatch = Required<Omit<DuplicateRow, 'index' | 'kind'>> & {
  sha256: string
  kind: Exclude<DuplicateRow['kind'], 'batch'>
}

const MAX_DUPLICATE_LOOKUP_FILES = 100

function uniqueHashes(hashes: ContentHash[]) {
  const byDigest = new Map<string, ContentHash>()
  for (const hash of hashes) {
    if (!byDigest.has(hash.sha256) || hash.visualHash !== undefined) byDigest.set(hash.sha256, hash)
  }
  return [...byDigest.values()]
}

async function lookupDuplicates(hashes: ContentHash[], signal: AbortSignal) {
  const byDigest = new Map<string, Omit<DuplicateRow, 'index'>[]>()
  const unique = uniqueHashes(hashes)
  for (let start = 0; start < unique.length; start += MAX_DUPLICATE_LOOKUP_FILES) {
    signal.throwIfAborted()
    const { matches } = await apiFetch<{ matches: DuplicateMatch[] }>('/uploads/duplicates', {
      method: 'POST', signal,
      body: JSON.stringify({ files: unique.slice(start, start + MAX_DUPLICATE_LOOKUP_FILES) }),
    })
    signal.throwIfAborted()
    for (const { sha256, ...match } of matches) {
      const rows = byDigest.get(sha256)
      if (rows) rows.push(match)
      else byDigest.set(sha256, [match])
    }
  }
  return byDigest
}

function duplicateRows(entries: { file: File; hash: ContentHash }[], matches: Awaited<ReturnType<typeof lookupDuplicates>>) {
  const firstNames = new Map<string, string>()
  const appearances = new Map<string, string>()
  const rows: DuplicateRow[] = []
  entries.forEach(({ file, hash }, index) => {
    const firstName = firstNames.get(hash.sha256)
    if (firstName === undefined) firstNames.set(hash.sha256, file.name)
    else rows.push({ index, kind: 'batch', name: firstName })

    if (hash.visualHash !== undefined && firstName === undefined) {
      const similar = appearances.get(hash.visualHash)
      if (similar === undefined) appearances.set(hash.visualHash, file.name)
      else rows.push({ index, kind: 'similar', name: similar })
    }
    for (const match of matches.get(hash.sha256) ?? []) rows.push({ ...match, index })
  })
  return rows
}

export async function checkUploadFiles({ files, signal, onChecked }: {
  files: File[]
  signal: AbortSignal
  onChecked: (count: number) => void
}) {
  const entries: { file: File; hash: ContentHash }[] = []
  const hasher = createUploadHasher(signal)
  try {
    for (const file of files) {
      const hash = await hasher.hash(file)
      signal.throwIfAborted()
      entries.push({ file, hash })
      onChecked(entries.length)
    }
  } finally {
    hasher.close()
  }
  const matches = await lookupDuplicates(entries.map(entry => entry.hash), signal)
  return { entries, rows: duplicateRows(entries, matches) }
}

export function selectUploads({ entries, rows }: Awaited<ReturnType<typeof checkUploadFiles>>, included?: number[]) {
  const selected = included === undefined ? undefined : new Set(included)
  const allowed = new Set(rows.filter(row => row.kind !== 'similar').map(row => row.index))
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
