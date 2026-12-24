import { useEffect, useRef, useState } from 'react'
import { FileArchive, FileText, Film, Image, Music, Presentation, Sheet } from 'lucide-react'
import { apiBlob } from '@/lib/api'
import { createThumbnailQueue } from '@/lib/thumbnail-queue'

const enqueue = createThumbnailQueue(3)
type CoverFile = { id?: string; name: string; mimeType?: string }

// Each object URL belongs to one mounted tile, never to a persistent or cross-user cache.
function Thumbnail({ id }: { id: string }) {
  const container = useRef<HTMLSpanElement>(null)
  const [src, setSrc] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let url = ''
    const load = () => enqueue(async () => {
      try {
        const blob = await apiBlob(`/files/${encodeURIComponent(id)}/thumbnail`, { signal })
        if (!signal.aborted && blob.type.startsWith('image/')) {
          url = URL.createObjectURL(blob)
          setSrc(url)
        }
      } catch {
        // A missing or unsupported thumbnail should never hide the underlying file.
      }
    }, signal)
    if (!('IntersectionObserver' in window)) return
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return
      observer.disconnect()
      load()
    }, { rootMargin: '200px' })
    observer.observe(container.current!)
    return () => {
      observer.disconnect()
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [id])
  return <span ref={container} className="absolute inset-0">
    {src && <img src={src} alt="" draggable={false} decoding="async" onError={() => setSrc('')} className="size-full object-cover" />}
  </span>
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

/** The parent supplies the aspect ratio, corner radius and accessible file name. */
export function FileCover({ file }: { file: CoverFile }) {
  const mime = file.mimeType ?? ''
  const extension = file.name.match(/\.([a-z0-9]{1,8})$/i)?.[1].toUpperCase() ?? 'FILE'
  const { Icon, ink, paper } = coverStyle(mime, extension)
  const canPreview = /^(image\/(jpeg|png|webp|gif|heic|heif|avif)|video\/(mp4|quicktime|webm))$/i.test(mime)
  return (
    <span aria-hidden="true" className="relative block size-full overflow-hidden" style={{ backgroundColor: paper, color: ink }}>
      <svg className="size-full" viewBox="0 0 300 185" preserveAspectRatio="xMidYMid slice" fill="none">
        <path d="M0 0h300v185H0z" fill="currentColor" opacity=".03" />
        <g transform="rotate(-10 222 88)">
          <rect x="142" y="-36" width="194" height="254" rx="90" fill="currentColor" opacity=".1" />
          {Array.from({ length: 7 }, (_, i) => <ellipse key={i} cx={239} cy={92} rx={87-i*9} ry={109-i*10} stroke="currentColor" opacity=".5" />)}
        </g>
        <Icon x={26} y={32} width={32} height={32} strokeWidth={1.5} />
        <text x={26} y={142} fontFamily="Georgia, serif" fontSize={extension.length > 5 ? 20 : 32} fill="currentColor">{extension}</text>
      </svg>
      {canPreview && file.id && <Thumbnail key={file.id} id={file.id} />}
      {mime.startsWith('video/') && <span className="absolute bottom-2 left-2 rounded-md bg-black/65 p-1.5 text-white"><Film size={15} /></span>}
    </span>
  )
}
