import type { MouseEvent, ReactNode } from 'react'
import { DriveSkeleton } from '@/components/drive/DriveSkeleton'
import { FolderGrid } from '@/components/drive/FolderGrid'
import { FileGrid } from '@/components/drive/FileGrid'
import { FileTable } from '@/components/drive/FileTable'
import type { FileItem, FolderItem } from '@/data/drive-data'
import type { FileViewMode } from './preferences'
import { SortPicker } from './controls'

type FoldersSectionProps = {
  pending: boolean
  folderSlots: number
  folders: FolderItem[]
  counts: Map<string, number> | undefined
  folderOrder: string
  onFolderOrderChange: (value: string) => void
  driveTools: ReactNode
  onFolderMenu: (event: MouseEvent<HTMLElement>, folder: FolderItem) => void
  onFolderOpen: (folder: FolderItem) => void
  onDropItem: (fileId: string, folderId: string) => void
}

export function FoldersSection(props: FoldersSectionProps) {
  return (
    <section>
      <div className="folio-section" data-pending={props.pending}>
        <h2>Folders</h2>
        <div className="folio-tools">
          {props.driveTools}
          <SortPicker
            label="Sort folders"
            choices={['Name', 'Last updated']}
            value={props.folderOrder}
            onChange={props.onFolderOrderChange}
          />
        </div>
      </div>
      {props.pending ? (
        <DriveSkeleton
          folders
          scale="xs"
          count={props.folderSlots}
          label="Loading folders…"
        />
      ) : (
        <FolderGrid
          items={props.folders}
          counts={props.counts}
          sizeScale="xs"
          onFolderMenu={props.onFolderMenu}
          onFolderOpen={props.onFolderOpen}
          onDropItem={props.onDropItem}
        />
      )}
    </section>
  )
}

type ListingBodyProps = {
  files: FileItem[]
  gridRevision: number
  fileViewMode: FileViewMode
  collection: {
    selectedFileIds: Set<string>
    starredFileIds?: ReadonlySet<string> | null
    onToggleFile: (file: FileItem, shift?: boolean) => void
    onFileContextMenu: (event: MouseEvent<HTMLElement>, file: FileItem) => void
    onOpen: (file: FileItem) => void
  }
  onCopyFile: (file: FileItem) => void
}

export function ListingBody({
  files,
  gridRevision,
  fileViewMode,
  collection,
  onCopyFile,
}: ListingBodyProps) {
  if (fileViewMode === 'grid') {
    return <FileGrid key={gridRevision} files={files} {...collection} sizeScale="xs" />
  }
  return (
    <FileTable
      key={gridRevision}
      files={files}
      {...collection}
      onCopy={(file) => {
        onCopyFile(file)
      }}
    />
  )
}
