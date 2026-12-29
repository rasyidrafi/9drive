import { Film } from 'lucide-react'
import { FileType } from '@/components/drive/FileGrid'
import { formatBytes } from '@/lib/api'
import { shifted } from '@/lib/collection-selection'
import { galleryDateInfo } from '@/lib/gallery'
import type { AlbumFile, Face } from './api'
import type { PeopleCollections } from './people-collections'
import Thumbnail from './thumbnail'
import '@/components/drive/file-thumbnail.css'

const MILLISECONDS_PER_SECOND = 1000
const SECONDS_PER_MINUTE = 60

function frameTime(milliseconds: number | null | undefined) {
  if (milliseconds == null || !Number.isFinite(milliseconds) || milliseconds < 0) return null
  const seconds = Math.floor(milliseconds / MILLISECONDS_PER_SECOND)
  const minutes = Math.floor(seconds / SECONDS_PER_MINUTE)
  return `${minutes}:${String(seconds % SECONDS_PER_MINUTE).padStart(2, '0')}`
}

function FrameThumbnail({ face, file, video, time }: { face: Face; file: AlbumFile | undefined; video: boolean; time: string | null }) {
  return <span className="folio-thumb album-frame-thumb"><span className="file-thumbnail" data-video={video || undefined}>
    <Thumbnail id={face.id} alt="" ignored={face.ignored === true} className="size-full" />
    {video && <span className="file-thumbnail-icon file-thumbnail-video" aria-hidden="true"><Film size={15} /></span>}
    {file?.sizeBytes !== undefined && <span className="file-thumbnail-size folio-bytes">{formatBytes(file.sizeBytes)}</span>}
    {time !== null && <span className="album-frame-time">{time}</span>}
  </span></span>
}

function frameKind(file: AlbumFile | undefined, video: boolean) {
  if (video) return 'video'
  return file?.mimeType.startsWith('image/') === true ? 'image' : 'doc'
}

function frameDate(face: Face, file: AlbumFile | undefined) {
  const date = galleryDateInfo(file ?? { createdAt: face.date }).date
  return date?.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) ?? 'Unknown date'
}

function FrameCard({ data, face, file, index }: { data: PeopleCollections; face: Face; file: AlbumFile | undefined; index: number }) {
  const selected = data.selection.selectedIds.has(face.id)
  const date = frameDate(face, file)
  const video = file?.mimeType.startsWith('video/') === true
  const time = video ? frameTime(face.timestampMs) : null
  const name = file?.name ?? 'Media'
  const frameNumber = data.faces.offset + index + 1
  const timeLabel = time !== null ? ` at ${time}` : ''
  const kind = frameKind(file, video)
  return <article className="folio-item" data-selected={selected} data-selecting={data.selection.selectedIds.size > 0}>
    <button type="button" className="folio-open" data-frame={face.id} aria-label={`View face frame ${frameNumber} in ${name}${timeLabel}`}
      onClick={() => data.viewer.openFrame(face)}>
      <FrameThumbnail face={face} file={file} video={video} time={time} />
      <span className="folio-details">
        <FileType file={{ name, kind }} />
        <span className="folio-name"><b title={name}>{name}</b><small>{date}</small></span>
      </span>
    </button>
    <input type="checkbox" className="folio-select" aria-label={`Select face frame in ${name}, frame ${frameNumber}${timeLabel}`}
      checked={selected} onChange={event => data.selection.toggleFace(face.id, shifted(event))} />
  </article>
}

export function FrameGrid({ data }: { data: PeopleCollections }) {
  const files = new Map((data.faces.data?.files ?? []).map(file => [file.id, file]))
  return <div className="folio-files people-face-frame-grid" data-scale="md" aria-label="Face frames">
    {data.faces.faces.map((face, index) => <FrameCard key={face.id} data={data} face={face} file={files.get(face.fileId)} index={index} />)}
  </div>
}
