import type { MouseEvent, ReactNode } from 'react'
import { DriveSkeleton } from '@/components/drive/DriveSkeleton'
import { FolderGrid, type FolderSizeScale } from '@/components/drive/FolderGrid'
import { FileGrid } from '@/components/drive/FileGrid'
import { FileTable } from '@/components/drive/FileTable'
import type { FileItem, FolderItem } from '@/data/drive-data'
import type { FileViewMode } from './preferences'
import { SortPicker } from './controls'

type FoldersSectionProps = {
  pending: boolean
  folderSlots: number
  folderSizeScale: FolderSizeScale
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
          scale={props.folderSizeScale}
          count={props.folderSlots}
          label="Loading folders…"
        />
      ) : (
        <FolderGrid
          items={props.folders}
          counts={props.counts}
          sizeScale={props.folderSizeScale}
          onFolderMenu={props.onFolderMenu}
          onFolderOpen={props.onFolderOpen}
          onDropItem={props.onDropItem}
        />
      )}
    </section>
  )
}

type ListingBodyProps = {
  showSizes: boolean
  files: FileItem[]
  gridRevision: number
  fileViewMode: FileViewMode
  folderSizeScale: FolderSizeScale
  collection: {
    selectedFileIds: Set<string>
    onToggleFile: (file: FileItem, shift?: boolean) => void
    onFileContextMenu: (event: MouseEvent<HTMLElement>, file: FileItem) => void
    onOpen: (file: FileItem) => void
  }
  onCopyFile: (file: FileItem) => void
}

export function ListingBody({
  showSizes,
  files,
  gridRevision,
  fileViewMode,
  folderSizeScale,
  collection,
  onCopyFile,
}: ListingBodyProps) {
  if (fileViewMode === 'grid') {
    return <FileGrid key={gridRevision} files={files} {...collection} sizeScale={folderSizeScale} showSizes={showSizes} />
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
