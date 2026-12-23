import {
  Folder, FolderOpen, Folders, Files, FileText, FileImage, FileVideo,
  FileMusic, FileCode, FileArchive, Briefcase, Camera, Pen, Plane,
  Archive, Cloud, CloudUpload, CloudDownload, HardDrive, Database, Server,
  Image, Images, Video, Film, Music, Headphones, Code,
  Terminal, Package, Box, BookOpen, Notebook, GraduationCap, Receipt,
  Wallet, ChartColumn, Calendar, Clock, Users, UserCheck, Share2,
  Lock, Shield, Star, Heart, Rocket, Sparkles
} from 'lucide-react'
import { useId } from 'react'
import type { FolderItem } from '@/data/drive-data'

const legacyColorMap: Record<string, string> = {
  'text-blue-500': '#3b82f6',
  'text-lime-500': '#84cc16',
  'text-cyan-400': '#22d3ee',
  'text-yellow-400': '#facc15',
  'text-orange-500': '#f97316',
}

export const defaultFolderColor = '#80ad8b'
export const defaultFolderIconUrl = 'https://api.iconify.design/lucide:folder.svg'

export const folderIconOptions = [
  { label: 'Folder', url: defaultFolderIconUrl, Icon: Folder },
  { label: 'Folder Open', url: 'https://api.iconify.design/lucide:folder-open.svg', Icon: FolderOpen },
  { label: 'Folders', url: 'https://api.iconify.design/lucide:folders.svg', Icon: Folders },
  { label: 'Files', url: 'https://api.iconify.design/lucide:files.svg', Icon: Files },
  { label: 'File Text', url: 'https://api.iconify.design/lucide:file-text.svg', Icon: FileText },
  { label: 'File Image', url: 'https://api.iconify.design/lucide:file-image.svg', Icon: FileImage },
  { label: 'File Video', url: 'https://api.iconify.design/lucide:file-video.svg', Icon: FileVideo },
  { label: 'File Music', url: 'https://api.iconify.design/lucide:file-music.svg', Icon: FileMusic },
  { label: 'File Code', url: 'https://api.iconify.design/lucide:file-code.svg', Icon: FileCode },
  { label: 'File Archive', url: 'https://api.iconify.design/lucide:file-archive.svg', Icon: FileArchive },
  { label: 'Briefcase', url: 'https://api.iconify.design/lucide:briefcase.svg', Icon: Briefcase },
  { label: 'Camera', url: 'https://api.iconify.design/lucide:camera.svg', Icon: Camera },
  { label: 'Pen', url: 'https://api.iconify.design/lucide:pen.svg', Icon: Pen },
  { label: 'Plane', url: 'https://api.iconify.design/lucide:plane.svg', Icon: Plane },
  { label: 'Archive', url: 'https://api.iconify.design/lucide:archive.svg', Icon: Archive },
  { label: 'Cloud', url: 'https://api.iconify.design/lucide:cloud.svg', Icon: Cloud },
  { label: 'Cloud Upload', url: 'https://api.iconify.design/lucide:cloud-upload.svg', Icon: CloudUpload },
  { label: 'Cloud Download', url: 'https://api.iconify.design/lucide:cloud-download.svg', Icon: CloudDownload },
  { label: 'Hard Drive', url: 'https://api.iconify.design/lucide:hard-drive.svg', Icon: HardDrive },
  { label: 'Database', url: 'https://api.iconify.design/lucide:database.svg', Icon: Database },
  { label: 'Server', url: 'https://api.iconify.design/lucide:server.svg', Icon: Server },
  { label: 'Image', url: 'https://api.iconify.design/lucide:image.svg', Icon: Image },
  { label: 'Images', url: 'https://api.iconify.design/lucide:images.svg', Icon: Images },
  { label: 'Video', url: 'https://api.iconify.design/lucide:video.svg', Icon: Video },
  { label: 'Film', url: 'https://api.iconify.design/lucide:film.svg', Icon: Film },
  { label: 'Music', url: 'https://api.iconify.design/lucide:music.svg', Icon: Music },
  { label: 'Headphones', url: 'https://api.iconify.design/lucide:headphones.svg', Icon: Headphones },
  { label: 'Code', url: 'https://api.iconify.design/lucide:code.svg', Icon: Code },
  { label: 'Terminal', url: 'https://api.iconify.design/lucide:terminal.svg', Icon: Terminal },
  { label: 'Package', url: 'https://api.iconify.design/lucide:package.svg', Icon: Package },
  { label: 'Box', url: 'https://api.iconify.design/lucide:box.svg', Icon: Box },
  { label: 'Book Open', url: 'https://api.iconify.design/lucide:book-open.svg', Icon: BookOpen },
  { label: 'Notebook', url: 'https://api.iconify.design/lucide:notebook.svg', Icon: Notebook },
  { label: 'Graduation Cap', url: 'https://api.iconify.design/lucide:graduation-cap.svg', Icon: GraduationCap },
  { label: 'Receipt', url: 'https://api.iconify.design/lucide:receipt.svg', Icon: Receipt },
  { label: 'Wallet', url: 'https://api.iconify.design/lucide:wallet.svg', Icon: Wallet },
  { label: 'Chart', url: 'https://api.iconify.design/lucide:chart-column.svg', Icon: ChartColumn },
  { label: 'Calendar', url: 'https://api.iconify.design/lucide:calendar.svg', Icon: Calendar },
  { label: 'Clock', url: 'https://api.iconify.design/lucide:clock.svg', Icon: Clock },
  { label: 'Users', url: 'https://api.iconify.design/lucide:users.svg', Icon: Users },
  { label: 'User Check', url: 'https://api.iconify.design/lucide:user-check.svg', Icon: UserCheck },
  { label: 'Share', url: 'https://api.iconify.design/lucide:share-2.svg', Icon: Share2 },
  { label: 'Lock', url: 'https://api.iconify.design/lucide:lock.svg', Icon: Lock },
  { label: 'Shield', url: 'https://api.iconify.design/lucide:shield.svg', Icon: Shield },
  { label: 'Star', url: 'https://api.iconify.design/lucide:star.svg', Icon: Star },
  { label: 'Heart', url: 'https://api.iconify.design/lucide:heart.svg', Icon: Heart },
  { label: 'Rocket', url: 'https://api.iconify.design/lucide:rocket.svg', Icon: Rocket },
  { label: 'Sparkles', url: 'https://api.iconify.design/lucide:sparkles.svg', Icon: Sparkles },
]

const palettes = [
  ['#a6c7a4', '#80ad8b', '#517f59', '#27563a'],
  ['#ffcf80', '#efad53', '#cd8238', '#8b4a15'],
  ['#b9cfe8', '#8baed2', '#658ab0', '#294e79'],
  ['#f5ad8e', '#e58466', '#c26048', '#8d3726'],
  ['#d2c5e6', '#af99cf', '#8a70a7', '#513a76'],
]
export const folderColorOptions = palettes.map((palette) => palette[1])
const legacyPalettes: Record<string, number> = {
  '#84cc16': 0, '#14b8a6': 0, '#facc15': 1, '#3b82f6': 2, '#22d3ee': 2, '#f97316': 3, '#ef4444': 3, '#a855f7': 4,
}

export function normalizeFolderColor(color?: string | null) {
  if (color?.startsWith('#')) return color
  return legacyColorMap[color ?? ''] ?? defaultFolderColor
}

// Keep the stored Iconify identifiers compatible without loading third-party images.
const folderIcons = new Map(folderIconOptions.map(({ url, Icon }) => [url, Icon]))

const papers = [
  <path d="M29 32h41m-41 6h70m-70 6h56" stroke="#a2b7a4" strokeWidth="2" />,
  <><circle cx="52" cy="45" r="15" fill="#ef9978" /><path d="M70 37h50m-50 6h32" stroke="#e7be83" strokeWidth="3" /></>,
  <><path d="M26 29h99v39H26z" fill="#abcfd7" /><circle cx="46" cy="39" r="6" fill="#ffdf9f" /><path d="M26 50l31-10 11 3 21-9 36 8v25H26" fill="#537f76" /></>,
  <><path d="M26 30h35v25H26z" fill="#ffd4a2" /><path d="M66 30h35v25H66z" fill="#8ca991" /><circle cx="46" cy="42" r="9" fill="#e98e74" /></>,
  <><path d="M26 32h80m-80 6h80m-80 6h80" stroke="#bdafcd" strokeWidth="1.8" /><path d="M35 25v30" stroke="#edaa96" /></>,
]
const emblems: Record<string, string> = {
  briefcase: 'M3 7h18v13H3zM9 7V4h6v3M3 11q9 5 18 0M12 13v2',
  heart: 'M12 21C-8 8 7 0 12 7c5-7 20 1 0 14Z',
  camera: 'M2 8h5l2-3h6l2 3h5v12H2zM16 13.5a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  plane: 'm2 11 8-2 6-7 2 1-3 7 7 3v2l-8-1-2 6 3 2H8l1-8-7-1Z',
  pen: 'M4 20l1-5L17 3q1-1 2 0l2 2q1 1 0 2L9 19zM14 6l4 4M5 15l4 4',
  folder: 'M3 6q0-2 2-2h5l3 3h6q2 0 2 2v9q0 2-2 2H5q-2 0-2-2Z',
}
const front = 'M3 61Q2 52 12 52H78Q85 52 90 47L99 39Q104 35 110 35H190Q199 35 198 45L192 127Q191 136 182 136H18Q9 136 9 127Z'

export function FolderVisual({ folder }: { folder: Pick<FolderItem, 'color' | 'iconUrl'> }) {
  const id = useId()
  const color = normalizeFolderColor(folder.color).toLowerCase()
  const index = legacyPalettes[color] ?? folderColorOptions.indexOf(color)
  const [top, low, deep, ink] = palettes[index] ?? [
    `color-mix(in srgb, ${color}, white 35%)`, color,
    `color-mix(in srgb, ${color}, black 24%)`, '#192c24',
  ]
  const url = folder.iconUrl || defaultFolderIconUrl
  const Icon = folderIcons.get(url) ?? Folder
  const path = emblems[url.match(/^https:\/\/api\.iconify\.design\/lucide:([a-z-]+)\.svg$/)?.[1] ?? '']
  return (
    <svg className="folio-folder-art" viewBox="0 0 201 139" aria-hidden="true">
      <defs>
        <linearGradient id={id} x2=".15" y2="1"><stop stopColor={top} /><stop offset="1" stopColor={low} /></linearGradient>
        <linearGradient id={`b${id}`} x2="0" y2="1"><stop stopColor={low} /><stop offset=".65" stopColor={deep} /></linearGradient>
      </defs>
      <path d="M6 119V23Q6 13 15 13H67Q73 13 78 18L84 24H185Q195 24 195 34L191 120Z" fill={`url(#b${id})`} stroke={deep} strokeWidth=".7" />
      <g className="folio-papers">
        <g transform="rotate(-6 106 52)">
          <rect x="26" y="11" width="147" height="95" rx="5" fill="#fffdf5" stroke="#0001" />
          <path d="M38 21h44m-44 6h80" stroke={low} strokeWidth="2" opacity=".6" />
        </g>
        <g transform="rotate(4 100 49)">
          <rect x="18" y="23" width="162" height="90" rx="4" fill="#fffdf6" stroke="#0002" />
          {papers[index] ?? papers[0]}
        </g>
      </g>
      <path d={front} transform="translate(0 -2)" fill="#382418" opacity=".1" />
      <path d={front} fill={`url(#${id})`} stroke={deep} strokeWidth=".8" />
      <path d="M5 62Q4 54 12 54H78Q86 54 91 49L101 40Q105 37 110 37H189Q197 37 196 45" fill="none" stroke="white" strokeWidth="1.6" opacity=".46" />
      <g transform="translate(23 96) scale(1.06)" fill="none" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.55">
        {path ? <><path transform="translate(0 1)" d={path} stroke="white" opacity=".4" /><path d={path} stroke={ink} opacity=".87" /></> :
          <Icon size={24} color={ink} strokeWidth={1.55} opacity=".87" />}
      </g>
    </svg>
  )
}
