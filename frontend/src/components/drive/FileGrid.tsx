import { Ellipsis } from 'lucide-react'
import { shifted } from '@/lib/collection-selection'
import type { CSSProperties, MouseEvent, ReactNode } from 'react'
import { FileThumbnail } from '@/components/drive/FileThumbnail'
import type { FolderSizeScale } from '@/components/drive/FolderGrid'
import { Button } from '@/components/ui/button'
import type { FileItem } from '@/data/drive-data'
import { useFileWindow } from './use-file-window'
import './folio-drive.css'

const fileTypes = new Map<string, [string, string]>([
  ['pdf', ['#d35d49', 'PDF']],
  ['xlsx', ['#33805c', 'X']],
  ['pptx', ['#db763e', 'P']],
  ['docx', ['#4883bf', 'W']],
])
const PDF_SYMBOL_FONT_SIZE = 9
const SYMBOL_FONT_SIZE = 14

export function FileType({ file }: { file: Pick<FileItem, 'name' | 'kind'> }) {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
  const [color, symbol] = fileTypes.get(ext) ?? ['#548ac1', file.kind === 'image' ? 'image' : '≡']
  return (
    <svg className="folio-type" viewBox="0 0 26 30" aria-hidden="true">
      <path d="M3 4Q3 1 6 1H16L24 9V26Q24 29 21 29H6Q3 29 3 26Z" fill={color} />
      <path d="M16 1v5q0 3 3 3h5" fill="#ffffff80" />
      {symbol === 'image' ? <><circle cx="10" cy="13" r="2.2" fill="white" /><path d="M6 23l5-6 3 3 4-6 4 9Z" fill="white" /></> :
        <text x="13.5" y="22" textAnchor="middle" fontSize={symbol === 'PDF' ? PDF_SYMBOL_FONT_SIZE : SYMBOL_FONT_SIZE} fontWeight="bold" fill="white">{symbol}</text>}
    </svg>
  )
}

export type FileCollectionProps = {
  files: FileItem[]
  selectedFileIds?: Set<string>
  starredFileIds?: ReadonlySet<string> | null
  onFileContextMenu?: (event: MouseEvent<HTMLElement>, file: FileItem) => void
  onToggleFile?: (file: FileItem, shift?: boolean) => void
  onOpen?: (file: FileItem) => void
}

type FileCardProps = {
  file: FileItem
  index: number
  count: number
  selected: boolean | undefined
  starred: boolean
  selecting: boolean
  style: CSSProperties | undefined
  listMeta?: (file: FileItem) => ReactNode
  shortcuts?: (file: FileItem) => ReactNode
  onFileContextMenu?: (event: MouseEvent<HTMLElement>, file: FileItem) => void
  onToggleFile?: (file: FileItem, shift?: boolean) => void
  onOpen?: (file: FileItem) => void
  onFocus: () => void
  onBlur: () => void
  onBeginDrag: () => void
  onDragEnd: () => void
}

function FileCard({ file, index, count, selected, starred, selecting, style, listMeta, shortcuts, onFileContextMenu, onToggleFile, onOpen, onFocus, onBlur, onBeginDrag, onDragEnd }: FileCardProps) {
  return (
    <article
      className="folio-item"
      style={style}
      aria-posinset={index + 1}
      aria-setsize={count}
      onFocus={onFocus}
      onBlur={onBlur}
      onDragEnd={onDragEnd}
      data-selected={selected}
      data-selecting={selecting}
      draggable={typeof file.id === 'string' && file.id !== ''}
      onDragStart={(event) => {
        onBeginDrag()
        event.dataTransfer.setData('text/plain', file.id ?? '')
        event.dataTransfer.effectAllowed = 'move'
      }}
      onContextMenu={(event) => onFileContextMenu?.(event, file)}
    >
      <button
        type="button" className="folio-open" title={[file.name, file.size, file.access, file.folderName].filter(Boolean).join(' · ')}
        disabled={!onOpen && !onToggleFile}
        onClick={(event) => {
          if (selecting || event.ctrlKey || event.metaKey || event.shiftKey || !onOpen) onToggleFile?.(file, event.shiftKey)
          else onOpen(file)
        }}
      >
        <span className="folio-thumb"><FileThumbnail file={file} size={listMeta ? undefined : file.size} starred={starred} suppressThumbnail={file.presentation !== undefined} /></span>
        <span className="folio-details">
          <FileType file={file} />
          <span className="folio-name"><b>{file.name}</b><FileSubtitle file={file} listMeta={listMeta} /></span>
          {listMeta && <span className="folio-bytes">{file.size}</span>}
        </span>
      </button>
      {onToggleFile && <input type="checkbox" className="folio-select" aria-label={`Select ${file.name}`} checked={!!selected} onChange={event => onToggleFile(file, shifted(event))} />}
      {shortcuts?.(file)}
      {onFileContextMenu && <Button variant="ghost" size="icon" className="folio-more" onClick={(event) => onFileContextMenu(event, file)} aria-label={`Open ${file.name} menu`}><Ellipsis /></Button>}
    </article>
  )
}

function FileSubtitle({ file, listMeta }: { file: FileItem; listMeta?: (file: FileItem) => ReactNode }) {
  if (file.integrityError !== undefined) return <small className="folio-integrity-error" title="Stored bytes differ from the selected file. Upload it again.">File mismatch. Upload again.</small>
  if (file.verificationPending === true) return <small>Verifying upload…</small>
  return <small>{listMeta ? listMeta(file) : file.date}</small>
}

export function FileGrid({ files, selectedFileIds, starredFileIds, sizeScale = 'md', onFileContextMenu, onToggleFile, onOpen, listMeta, shortcuts }: FileCollectionProps & {
  sizeScale?: FolderSizeScale
  listMeta?: (file: FileItem) => ReactNode
  shortcuts?: (file: FileItem) => ReactNode
}) {
  const windowed = useFileWindow({ count: files.length, list: !!listMeta, scale: sizeScale })
  return (
    <div ref={windowed.root} style={windowed.height === undefined ? undefined : { position: 'relative', height: windowed.height, overflowAnchor: 'none' }}
      className={listMeta ? 'folio-files folio-list' : 'folio-files'} data-scale={sizeScale}>
      {windowed.indices.map(index => {
        const file = files.at(index)
        if (!file) return null
        const selected = selectedFileIds?.has(file.id ?? '')
        const selecting = Boolean(selectedFileIds?.size)
        return (
          <FileCard
            key={file.id ?? file.name}
            file={file}
            index={index}
            count={files.length}
            selected={selected}
            starred={typeof file.id === 'string' && starredFileIds?.has(file.id) === true}
            selecting={selecting}
            style={windowed.position(index)}
            listMeta={listMeta}
            shortcuts={shortcuts}
            onFileContextMenu={onFileContextMenu}
            onToggleFile={onToggleFile}
            onOpen={onOpen}
            onFocus={() => windowed.setFocused(index)}
            onBlur={() => windowed.setFocused(-1)}
            onBeginDrag={() => windowed.setDragging(index)}
            onDragEnd={() => windowed.setDragging(-1)}
          />
        )
      })}
    </div>
  )
}
