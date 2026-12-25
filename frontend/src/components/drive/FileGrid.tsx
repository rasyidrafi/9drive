import { Ellipsis } from 'lucide-react'
import type { MouseEvent, ReactNode } from 'react'
import { FileCover } from '@/components/drive/FileCover'
import type { FolderSizeScale } from '@/components/drive/FolderGrid'
import { Button } from '@/components/ui/button'
import type { FileItem } from '@/data/drive-data'
import { useFileWindow } from './use-file-window'
import './folio-drive.css'

const fileTypes: Record<string, [string, string]> = {
  pdf: ['#d35d49', 'PDF'], xlsx: ['#33805c', 'X'], pptx: ['#db763e', 'P'], docx: ['#4883bf', 'W'],
}

function FileType({ file }: { file: FileItem }) {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
  const [color, symbol] = Object.hasOwn(fileTypes, ext) ? fileTypes[ext] : ['#548ac1', file.kind === 'image' ? 'image' : '≡']
  return (
    <svg className="folio-type" viewBox="0 0 26 30" aria-hidden="true">
      <path d="M3 4Q3 1 6 1H16L24 9V26Q24 29 21 29H6Q3 29 3 26Z" fill={color} />
      <path d="M16 1v5q0 3 3 3h5" fill="#ffffff80" />
      {symbol === 'image' ? <><circle cx="10" cy="13" r="2.2" fill="white" /><path d="M6 23l5-6 3 3 4-6 4 9Z" fill="white" /></> :
        <text x="13.5" y="22" textAnchor="middle" fontSize={symbol === 'PDF' ? 9 : 14} fontWeight="bold" fill="white">{symbol}</text>}
    </svg>
  )
}

export type FileCollectionProps = {
  files: FileItem[]
  selectedFileIds?: Set<string>
  onFileContextMenu?: (event: MouseEvent<HTMLElement>, file: FileItem) => void
  onToggleFile?: (file: FileItem) => void
  onOpen?: (file: FileItem) => void
}

export function FileGrid({ files, selectedFileIds, sizeScale = 'md', onFileContextMenu, onToggleFile, onOpen, listMeta, shortcuts }: FileCollectionProps & {
  sizeScale?: FolderSizeScale
  listMeta?: (file: FileItem) => ReactNode
  shortcuts?: (file: FileItem) => ReactNode
}) {
  const windowed = useFileWindow(files.length, !!listMeta, sizeScale)
  return (
    <div ref={windowed.root} style={windowed.height === undefined ? undefined : { position: 'relative', height: windowed.height, overflowAnchor: 'none' }}
      className={listMeta ? 'folio-files folio-list' : 'folio-files'} data-scale={sizeScale}>
      {windowed.indices.map(index => {
        const file = files[index]
        const selected = selectedFileIds?.has(file.id ?? '')
        const selecting = Boolean(selectedFileIds?.size)
        return (
          <article
            key={file.id ?? file.name}
            className="folio-item"
            style={windowed.position(index)}
            aria-posinset={index + 1}
            aria-setsize={files.length}
            onFocus={() => windowed.setFocused(index)}
            onBlur={() => windowed.setFocused(-1)}
            onDragEnd={() => windowed.setDragging(-1)}
            data-selected={selected}
            data-selecting={selecting}
            draggable={!!file.id}
            onDragStart={(event) => {
              windowed.setDragging(index)
              event.dataTransfer.setData('text/plain', file.id ?? '')
              event.dataTransfer.effectAllowed = 'move'
            }}
            onContextMenu={(event) => onFileContextMenu?.(event, file)}
          >
            <button
              type="button" className="folio-open" title={[file.name, file.size, file.access, file.folderName].filter(Boolean).join(' · ')}
              disabled={!onOpen && !onToggleFile}
              onClick={(event) => {
                if (selecting || event.ctrlKey || event.metaKey || !onOpen) onToggleFile?.(file)
                else onOpen(file)
              }}
            >
              <span className="folio-thumb"><FileCover file={file} /></span>
              <span className="folio-details">
                <FileType file={file} />
                <span className="folio-name"><b>{file.name}</b><small>{listMeta ? listMeta(file) : file.date}</small></span>
              </span>
            </button>
            {onToggleFile && <input type="checkbox" className="folio-select" aria-label={`Select ${file.name}`} checked={!!selected} onChange={() => onToggleFile(file)} />}
            {shortcuts?.(file)}
            {onFileContextMenu && <Button variant="ghost" size="icon" className="folio-more" onClick={(event) => onFileContextMenu(event, file)} aria-label={`Open ${file.name} menu`}><Ellipsis /></Button>}
          </article>
        )
      })}
    </div>
  )
}
