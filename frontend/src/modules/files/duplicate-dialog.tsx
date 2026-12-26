import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { formatBytes, formatDate } from '@/lib/api'
import type { DuplicateRow } from './upload-preflight'

export type DuplicateDialogProps = {
  files: File[]
  checked: number
  rows?: DuplicateRow[]
  onCancel: () => void
  onConfirm: (included: number[]) => void
}

const matchLabels: Record<DuplicateRow['kind'], string> = {
  batch: 'Duplicate in this upload',
  original: 'Matches an existing original',
  current: 'Matches an existing file',
  pending: 'Match still processing',
  similar: 'Similar file',
}

function isExactDuplicate(row: DuplicateRow) {
  return row.kind === 'batch' || row.kind === 'original' || row.kind === 'current'
}

function existingFileHref({ fileId, folderId }: DuplicateRow) {
  if (fileId === undefined || fileId === '') return undefined
  const search = new URLSearchParams({ fileId })
  if (folderId !== undefined && folderId !== null && folderId !== '') search.set('folderId', folderId)
  return `/all-files?${search}`
}

function MatchDetails({ row }: { row: DuplicateRow }) {
  const href = existingFileHref(row)
  const folder = row.folderName ?? (row.folderId === null ? 'My drive' : undefined)
  const uploaded = row.uploadedAt
  const hasDate = uploaded !== undefined && Number.isFinite(Date.parse(uploaded))

  return (
    <li className="rounded-lg border border-line bg-surface px-2.5 py-2">
      <p className="text-xs text-dim">{matchLabels[row.kind]}</p>
      {href === undefined ? <p className="text-sm">{row.name}</p> : (
        <a href={href} target="_blank" rel="noopener noreferrer" className="block w-fit max-w-full text-sm text-accent underline underline-offset-2">
          {row.name}<span className="sr-only"> (existing file, opens in a new tab)</span>
        </a>
      )}
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-dim">
        {folder !== undefined && folder !== '' && <span>In {folder}</span>}
        {hasDate && <span>Uploaded <time dateTime={uploaded}>{formatDate(uploaded)}</time></span>}
        {row.compressed === true && <span>Original was compressed</span>}
      </div>
    </li>
  )
}

function FileMatches({ matches, file, include, onToggle }: {
  matches: DuplicateRow[]
  file: File
  include: boolean
  onToggle: () => void
}) {
  const exact = matches.some(isExactDuplicate)
  const label = exact ? 'Upload anyway' : 'Include in upload'
  return (
    <li className="grid min-w-0 gap-x-4 gap-y-2 border-b border-line px-3 py-3 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_auto]">
      <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
        <p className="text-sm font-medium text-ink">{file.name}</p>
        <p className="text-xs text-dim">{formatBytes(file.size)}</p>
        <ul className="grid gap-1.5 pt-1">
          {matches.map(row => <MatchDetails key={`${row.kind}:${row.fileId ?? row.name}`} row={row} />)}
        </ul>
      </div>
      <label className="flex min-h-9 w-fit cursor-pointer items-center gap-2 self-start text-sm font-medium">
        <input
          type="checkbox"
          className="size-4 shrink-0 accent-accent"
          checked={include}
          onChange={onToggle}
          aria-label={`${label}: ${file.name}`}
        />
        {label}
      </label>
    </li>
  )
}

function groupMatches(rows: DuplicateRow[], files: File[]) {
  const groups = new Map<number, DuplicateRow[]>()
  for (const row of rows) {
    const group = groups.get(row.index)
    if (group) group.push(row)
    else groups.set(row.index, [row])
  }
  return [...groups].flatMap(([index, matches]) => {
    const file = files.at(index)
    return file ? [{ index, matches, file }] : []
  })
}

function DuplicateReview({ rows, files, onCancel, onConfirm }: Omit<DuplicateDialogProps, 'checked' | 'rows'> & {
  rows: DuplicateRow[]
}) {
  const groups = groupMatches(rows, files)
  const duplicates = groups.flatMap(({ index, matches }) => matches.some(isExactDuplicate) ? [index] : [])
  const [excluded, setExcluded] = useState<ReadonlySet<number>>(() => new Set(duplicates))
  const skipped = new Set(groups.map(({ index }) => index).filter(index => excluded.has(index)))
  const included = files.flatMap((_file, index) => skipped.has(index) ? [] : [index])
  const savedBytes = [...skipped].reduce((bytes, index) => bytes + (files.at(index)?.size ?? 0), 0)
  const allDuplicatesIncluded = duplicates.every(index => !skipped.has(index))

  function toggle(index: number) {
    setExcluded(current => {
      const next = new Set(current)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }

  return (
    <div className="grid min-w-0 gap-4">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p className="text-sm font-medium">{files.length - groups.length} new · {duplicates.length} exact {duplicates.length === 1 ? 'duplicate' : 'duplicates'}</p>
        {duplicates.length > 0 && (
          <Button type="button" variant="outline" size="sm" onClick={() => {
            const next = new Set(skipped)
            for (const index of duplicates) {
              if (allDuplicatesIncluded) next.add(index)
              else next.delete(index)
            }
            setExcluded(next)
          }}>
            {allDuplicatesIncluded ? 'Skip all duplicates' : 'Upload all duplicates'}
          </Button>
        )}
      </div>
      {rows.length > 0 && (
        <ul aria-label="Files with matches" className="max-h-[min(45dvh,22rem)] min-w-0 overflow-y-auto rounded-xl border border-line bg-inset">
          {groups.map(({ index, matches, file }) => (
            <FileMatches key={index} matches={matches} file={file} include={!skipped.has(index)} onToggle={() => toggle(index)} />
          ))}
        </ul>
      )}
      {rows.length === 0 && <p className="text-sm text-dim">No matching files found.</p>}
      <p role="status" className="rounded-xl bg-inset px-3 py-2 text-sm text-dim">
        <strong className="font-semibold text-ink">{included.length} of {files.length} to upload</strong>
        {' · '}{skipped.size} skipped{' · '}{formatBytes(savedBytes)} saved
      </p>
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" onClick={onCancel}>Cancel</Button>
        <Button type="button" onClick={() => onConfirm(included)}>
          {included.length === 0 ? 'Finish without uploading' : `Upload ${included.length} ${included.length === 1 ? 'file' : 'files'}`}
        </Button>
      </div>
    </div>
  )
}

export function DuplicateDialog({ files, checked, rows, onCancel, onConfirm }: DuplicateDialogProps) {
  const checking = rows === undefined
  const progress = Math.max(0, Math.min(checked, files.length))
  return (
    <Dialog
      open
      title={checking ? 'Checking for duplicates' : 'Review upload matches'}
      description={checking
        ? 'Nothing is uploaded until the check finishes.'
        : 'Exact duplicates are skipped by default. Similar or in-progress matches alone won’t be skipped.'}
      className="max-w-xl"
      onClose={onCancel}
    >
      {checking ? (
        <div className="grid gap-4">
          <div className="grid gap-2">
            <p className="text-sm text-dim">{progress} of {files.length} files checked</p>
            <progress aria-label="Files checked for duplicates" className="h-2 w-full accent-accent" value={progress} max={Math.max(1, files.length)} />
            {progress === files.length && <p className="text-xs text-dim">Looking for matches in My drive…</p>}
          </div>
          <div className="flex justify-end">
            <Button type="button" variant="outline" onClick={onCancel}>Cancel</Button>
          </div>
        </div>
      ) : <DuplicateReview files={files} rows={rows} onCancel={onCancel} onConfirm={onConfirm} />}
    </Dialog>
  )
}
