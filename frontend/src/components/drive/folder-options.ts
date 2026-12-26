import {
  Folder,
  FolderOpen,
  Folders,
  Files,
  FileText,
  FileImage,
  FileVideo,
  FileMusic,
  FileCode,
  FileArchive,
  Briefcase,
  Camera,
  Pen,
  Plane,
  Archive,
  Cloud,
  CloudUpload,
  CloudDownload,
  HardDrive,
  Database,
  Server,
  Image,
  Images,
  Video,
  Film,
  Music,
  Headphones,
  Code,
  Terminal,
  Package,
  Box,
  BookOpen,
  Notebook,
  GraduationCap,
  Receipt,
  Wallet,
  ChartColumn,
  Calendar,
  Clock,
  Users,
  UserCheck,
  Share2,
  Lock,
  Shield,
  Star,
  Heart,
  Rocket,
  Sparkles,
} from 'lucide-react'

const legacyColorMap = new Map([
  ['text-blue-500', '#3b82f6'],
  ['text-lime-500', '#84cc16'],
  ['text-cyan-400', '#22d3ee'],
  ['text-yellow-400', '#facc15'],
  ['text-orange-500', '#f97316'],
])

export const defaultFolderColor = '#80ad8b'
export const defaultFolderIconUrl = 'https://api.iconify.design/lucide:folder.svg'

export const folderIconOptions = [
  { label: 'Folder', url: defaultFolderIconUrl, Icon: Folder },
  {
    label: 'Folder Open',
    url: 'https://api.iconify.design/lucide:folder-open.svg',
    Icon: FolderOpen,
  },
  { label: 'Folders', url: 'https://api.iconify.design/lucide:folders.svg', Icon: Folders },
  { label: 'Files', url: 'https://api.iconify.design/lucide:files.svg', Icon: Files },
  { label: 'File Text', url: 'https://api.iconify.design/lucide:file-text.svg', Icon: FileText },
  { label: 'File Image', url: 'https://api.iconify.design/lucide:file-image.svg', Icon: FileImage },
  { label: 'File Video', url: 'https://api.iconify.design/lucide:file-video.svg', Icon: FileVideo },
  { label: 'File Music', url: 'https://api.iconify.design/lucide:file-music.svg', Icon: FileMusic },
  { label: 'File Code', url: 'https://api.iconify.design/lucide:file-code.svg', Icon: FileCode },
  {
    label: 'File Archive',
    url: 'https://api.iconify.design/lucide:file-archive.svg',
    Icon: FileArchive,
  },
  { label: 'Briefcase', url: 'https://api.iconify.design/lucide:briefcase.svg', Icon: Briefcase },
  { label: 'Camera', url: 'https://api.iconify.design/lucide:camera.svg', Icon: Camera },
  { label: 'Pen', url: 'https://api.iconify.design/lucide:pen.svg', Icon: Pen },
  { label: 'Plane', url: 'https://api.iconify.design/lucide:plane.svg', Icon: Plane },
  { label: 'Archive', url: 'https://api.iconify.design/lucide:archive.svg', Icon: Archive },
  { label: 'Cloud', url: 'https://api.iconify.design/lucide:cloud.svg', Icon: Cloud },
  {
    label: 'Cloud Upload',
    url: 'https://api.iconify.design/lucide:cloud-upload.svg',
    Icon: CloudUpload,
  },
  {
    label: 'Cloud Download',
    url: 'https://api.iconify.design/lucide:cloud-download.svg',
    Icon: CloudDownload,
  },
  { label: 'Hard Drive', url: 'https://api.iconify.design/lucide:hard-drive.svg', Icon: HardDrive },
  { label: 'Database', url: 'https://api.iconify.design/lucide:database.svg', Icon: Database },
  { label: 'Server', url: 'https://api.iconify.design/lucide:server.svg', Icon: Server },
  { label: 'Image', url: 'https://api.iconify.design/lucide:image.svg', Icon: Image },
  { label: 'Images', url: 'https://api.iconify.design/lucide:images.svg', Icon: Images },
  { label: 'Video', url: 'https://api.iconify.design/lucide:video.svg', Icon: Video },
  { label: 'Film', url: 'https://api.iconify.design/lucide:film.svg', Icon: Film },
  { label: 'Music', url: 'https://api.iconify.design/lucide:music.svg', Icon: Music },
  {
    label: 'Headphones',
    url: 'https://api.iconify.design/lucide:headphones.svg',
    Icon: Headphones,
  },
  { label: 'Code', url: 'https://api.iconify.design/lucide:code.svg', Icon: Code },
  { label: 'Terminal', url: 'https://api.iconify.design/lucide:terminal.svg', Icon: Terminal },
  { label: 'Package', url: 'https://api.iconify.design/lucide:package.svg', Icon: Package },
  { label: 'Box', url: 'https://api.iconify.design/lucide:box.svg', Icon: Box },
  { label: 'Book Open', url: 'https://api.iconify.design/lucide:book-open.svg', Icon: BookOpen },
  { label: 'Notebook', url: 'https://api.iconify.design/lucide:notebook.svg', Icon: Notebook },
  {
    label: 'Graduation Cap',
    url: 'https://api.iconify.design/lucide:graduation-cap.svg',
    Icon: GraduationCap,
  },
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
] as const
export const folderColorOptions: string[] = palettes.map((palette) => palette[1])
const paletteIndexes = new Map<string, number>(
  folderColorOptions.map((color, index) => [color, index]),
)
const [green, amber, blue, coral, lavender] = palettes
const legacyColors = new Map<string, string>([
  ['#84cc16', green[1]],
  ['#14b8a6', green[1]],
  ['#facc15', amber[1]],
  ['#3b82f6', blue[1]],
  ['#22d3ee', blue[1]],
  ['#f97316', coral[1]],
  ['#ef4444', coral[1]],
  ['#a855f7', lavender[1]],
])

export function normalizeFolderColor(color?: string | null) {
  if (color?.startsWith('#')) return color
  return legacyColorMap.get(color ?? '') ?? defaultFolderColor
}

// WHY: Keep the stored Iconify identifiers compatible without loading third-party images.
const folderIcons = new Map(folderIconOptions.map(({ url, Icon }) => [url, Icon]))

export function resolveFolderIcon(url: string) {
  return folderIcons.get(url) ?? Folder
}

export function resolveFolderPalette(value?: string | null) {
  const color = normalizeFolderColor(value).toLowerCase()
  const index = paletteIndexes.get(legacyColors.get(color) ?? color)
  const preset = index === undefined ? undefined : palettes.at(index)
  const palette =
    preset ??
    ([
      `color-mix(in srgb, ${color}, white 35%)`,
      color,
      `color-mix(in srgb, ${color}, black 24%)`,
      '#192c24',
    ] as const)
  return { palette, paperIndex: index ?? 0 }
}
