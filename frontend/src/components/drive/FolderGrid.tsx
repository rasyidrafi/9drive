import { Ellipsis } from 'lucide-react'
import type { MouseEvent } from 'react'
import type { FolderItem } from '@/data/drive-data'
import { FolderVisual } from '@/components/drive/FolderVisual'
import { Button } from '@/components/ui/button'
import './folio-drive.css'

export type FolderSizeScale = 'xs' | 'sm' | 'md' | 'lg'

export function FolderGrid({ items, sizeScale, counts, onFolderMenu, onFolderOpen, onDropItem }: {
  items: FolderItem[]
  sizeScale: FolderSizeScale
  counts?: Map<string, number>
  onFolderMenu: (event: MouseEvent<HTMLElement>, folder: FolderItem) => void
  onFolderOpen: (folder: FolderItem) => void
  onDropItem: (fileId: string, folderId: string) => void
}) {
  return (
    <div className="folio-folders" data-scale={sizeScale}>
      {items.map((folder) => {
        const count = counts?.get(folder.id ?? '') ?? 0
        return (
          <article
            className="folio-item"
            key={folder.id ?? folder.name}
            onContextMenu={(event) => onFolderMenu(event, folder)}
            onDragOver={(event) => {
              if (!event.dataTransfer.types.includes('text/plain')) return
              event.preventDefault()
              event.dataTransfer.dropEffect = 'move'
              event.currentTarget.classList.add('drop-target')
            }}
            onDragLeave={(event) => event.currentTarget.classList.remove('drop-target')}
            onDrop={(event) => {
              event.preventDefault()
              event.currentTarget.classList.remove('drop-target')
              const fileId = event.dataTransfer.getData('text/plain')
              const folderId = folder.id ?? ''
              if (fileId !== '' && folderId !== '') onDropItem(fileId, folderId)
            }}
          >
            <button type="button" className="folio-open" title={folder.name} onClick={() => onFolderOpen(folder)}>
              <FolderVisual folder={folder} />
              <span className="folio-details">
                <span className="folio-name">
                  <b>{folder.name}</b>
                  <small>{counts ? `${count} ${count === 1 ? 'file' : 'files'}` : folder.updated}</small>
                </span>
              </span>
            </button>
            <Button variant="ghost" size="icon" className="folio-more" aria-label={`Open ${folder.name} menu`} onClick={(event) => onFolderMenu(event, folder)}>
              <Ellipsis />
            </Button>
          </article>
        )
      })}
    </div>
  )
}
