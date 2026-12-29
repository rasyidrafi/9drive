import { FileArchive, FileText, Film, Image, Music, Presentation, Sheet } from 'lucide-react'
import { PrivateThumbnail } from '@/components/ui/private-thumbnail'
import type { FilePresentation } from '@/data/drive-data'
import { thumbnailPath } from '@/lib/thumbnail-policy'
import { thumbnailObjectPosition, useThumbnailPresentation } from '@/lib/thumbnail-presentation'

const artworkOrbit = { count: 7, radiusX: 87, radiusY: 109, stepX: 9, stepY: 10 }
const artworkOrbitRadii = Array.from({ length: artworkOrbit.count }, (_unused, index) => ({
  radiusX: artworkOrbit.radiusX - index * artworkOrbit.stepX,
  radiusY: artworkOrbit.radiusY - index * artworkOrbit.stepY,
}))
const compactLabelThreshold = 5
const compactLabelFontSize = 20
const labelFontSize = 32

type CoverFile = {
  presentation?: FilePresentation
  integrityError?: string
  verificationPending?: boolean
  thumbnailVersion?: string | null
  thumbnailPositionX?: number | null
  thumbnailPositionY?: number | null
  id?: string
  name: string
  mimeType?: string
}

function coverStyle(mime: string, extension: string) {
  if (mime.startsWith('image/')) return { Icon: Image, ink: '#275c59', paper: '#b6d7cf' }
  if (mime.startsWith('video/')) return { Icon: Film, ink: '#ffedbe', paper: '#304c60' }
  if (mime.startsWith('audio/')) return { Icon: Music, ink: '#514070', paper: '#dfd5ea' }
  if (/spreadsheet|excel|csv/.test(mime)) return { Icon: Sheet, ink: '#255337', paper: '#bfd7b3' }
  if (/presentation|powerpoint/.test(mime)) return { Icon: Presentation, ink: '#873c21', paper: '#f9b790' }
  if (/zip|compressed|archive|tar$/.test(mime)) return { Icon: FileArchive, ink: '#705128', paper: '#e9d09d' }
  if (extension === 'PDF') return { Icon: FileText, ink: '#963e2c', paper: '#f4d2bd' }
  return { Icon: FileText, ink: '#32523e', paper: '#e4e0c9' }
}

function FileArtwork({ file }: { file: CoverFile }) {
  const extension = file.name.match(/\.([a-z0-9]{1,8})$/i)?.[1].toUpperCase() ?? 'FILE'
  const { Icon, ink, paper } = coverStyle(file.mimeType ?? '', extension)
  return (
    <span aria-hidden="true" className="relative block size-full overflow-hidden" style={{ backgroundColor: paper, color: ink }}>
      <svg className="size-full" viewBox="0 0 300 185" preserveAspectRatio="xMidYMid slice" fill="none">
        <path d="M0 0h300v185H0z" fill="currentColor" opacity=".03" />
        <g transform="rotate(-10 222 88)">
          <rect x="142" y="-36" width="194" height="254" rx="90" fill="currentColor" opacity=".1" />
          {artworkOrbitRadii.map(({ radiusX, radiusY }) => <ellipse key={radiusX} cx={239} cy={92} rx={radiusX} ry={radiusY} stroke="currentColor" opacity=".5" />)}
        </g>
        <Icon x={26} y={32} width={32} height={32} strokeWidth={1.5} />
        <text x={26} y={142} fontFamily="var(--display)" fontSize={extension.length > compactLabelThreshold ? compactLabelFontSize : labelFontSize} fill="currentColor">{extension}</text>
      </svg>
    </span>
  )
}

function VideoIcon({ mime, visible }: { mime: string; visible: boolean }) {
  if (!visible || !mime.startsWith('video/')) return null
  return <span className="file-cover-video-icon absolute bottom-2 left-2 rounded-md bg-black/65 p-1.5 text-white"><Film size={15} /></span>
}

function coverThumbnailVersion(version: string | null, recovery?: FilePresentation) {
  if (version === null || version === '') return undefined
  if (recovery === undefined || recovery.outcome === 'NORMAL') return version
  if (!/^[a-f0-9]{64}$/.test(recovery.version)) return undefined
  // WHY: A repair must never reuse a cached thumbnail of the original or an earlier repair.
  return `${version}.${recovery.version}`
}

function coverThumbnailPath({ file, thumbnailVersion, suppressThumbnail }: {
  file: CoverFile; thumbnailVersion: string | null; suppressThumbnail: boolean
}) {
  if (suppressThumbnail || file.integrityError !== undefined || file.verificationPending === true || file.id === undefined || file.id === '') return undefined
  const mime = file.mimeType ?? ''
  if (!/^(image\/(jpeg|png|webp|gif|heic|heif|avif)|video\/(mp4|quicktime|webm))$/i.test(mime)) return undefined
  const version = coverThumbnailVersion(thumbnailVersion, file.presentation)
  return version === undefined ? undefined : thumbnailPath({ id: file.id, thumbnailVersion: version })
}

export function FileCover({ file, showVideoIcon = true, suppressThumbnail = false }: { file: CoverFile; showVideoIcon?: boolean; suppressThumbnail?: boolean }) {
  const presentation = useThumbnailPresentation({
    id: file.id ?? '',
    thumbnailVersion: file.thumbnailVersion,
    thumbnailPositionX: file.thumbnailPositionX,
    thumbnailPositionY: file.thumbnailPositionY,
  })
  const mime = file.mimeType ?? ''
  const path = coverThumbnailPath({ file, thumbnailVersion: presentation.thumbnailVersion, suppressThumbnail })
  const artwork = <FileArtwork file={file} />
  return (
    <span aria-hidden="true" className="relative block size-full overflow-hidden">
      {path !== undefined
        ? <PrivateThumbnail path={path} alt="" objectPosition={thumbnailObjectPosition(presentation)} fallback={artwork} />
        : artwork}
      <VideoIcon mime={mime} visible={showVideoIcon} />
    </span>
  )
}
