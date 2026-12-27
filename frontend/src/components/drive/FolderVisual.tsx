import { useId } from 'react'
import type { FolderItem } from '@/data/drive-data'
import { defaultFolderIconUrl, resolveFolderIcon, resolveFolderPalette } from './folder-options'

const papers = [
  <path key="lines" d="M29 32h41m-41 6h70m-70 6h56" stroke="#a2b7a4" strokeWidth="2" />,
  <><circle cx="52" cy="45" r="15" fill="#ef9978" /><path d="M70 37h50m-50 6h32" stroke="#e7be83" strokeWidth="3" /></>,
  <><path d="M26 29h99v39H26z" fill="#abcfd7" /><circle cx="46" cy="39" r="6" fill="#ffdf9f" /><path d="M26 50l31-10 11 3 21-9 36 8v25H26" fill="#537f76" /></>,
  <><path d="M26 30h35v25H26z" fill="#ffd4a2" /><path d="M66 30h35v25H66z" fill="#8ca991" /><circle cx="46" cy="42" r="9" fill="#e98e74" /></>,
  <><path d="M26 32h80m-80 6h80m-80 6h80" stroke="#bdafcd" strokeWidth="1.8" /><path d="M35 25v30" stroke="#edaa96" /></>,
]
const emblems = new Map([
  ['briefcase', 'M3 7h18v13H3zM9 7V4h6v3M3 11q9 5 18 0M12 13v2'],
  ['heart', 'M12 21C-8 8 7 0 12 7c5-7 20 1 0 14Z'],
  ['camera', 'M2 8h5l2-3h6l2 3h5v12H2zM16 13.5a4 4 0 1 1-8 0 4 4 0 1 1 8 0'],
  ['plane', 'm2 11 8-2 6-7 2 1-3 7 7 3v2l-8-1-2 6 3 2H8l1-8-7-1Z'],
  ['pen', 'M4 20l1-5L17 3q1-1 2 0l2 2q1 1 0 2L9 19zM14 6l4 4M5 15l4 4'],
  ['folder', 'M3 6q0-2 2-2h5l3 3h6q2 0 2 2v9q0 2-2 2H5q-2 0-2-2Z'],
])
const front = 'M3 61Q2 52 12 52H78Q85 52 90 47L99 39Q104 35 110 35H190Q199 35 198 45L192 127Q191 136 182 136H18Q9 136 9 127Z'

function FolderEmblem({ url, ink }: { url: string; ink: string }) {
  const Icon = resolveFolderIcon(url)
  const path = emblems.get(url.match(/^https:\/\/api\.iconify\.design\/lucide:([a-z-]+)\.svg$/)?.[1] ?? '')
  return (
    <g transform="translate(23 96) scale(1.06)" fill="none" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.55">
      {path !== undefined ? <><path transform="translate(0 1)" d={path} stroke="white" opacity=".4" /><path d={path} stroke={ink} opacity=".87" /></> :
        <Icon size={24} color={ink} strokeWidth={1.55} opacity=".87" />}
    </g>
  )
}

export function FolderVisual({ folder }: { folder: Pick<FolderItem, 'color' | 'iconUrl'> }) {
  const id = useId()
  const { palette: [top, low, deep, ink], paperIndex } = resolveFolderPalette(folder.color)
  const url = folder.iconUrl === '' ? defaultFolderIconUrl : folder.iconUrl ?? defaultFolderIconUrl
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
          {papers.at(paperIndex)}
        </g>
      </g>
      <path d={front} transform="translate(0 -2)" fill="#382418" opacity=".1" />
      <path d={front} fill={`url(#${id})`} stroke={deep} strokeWidth=".8" />
      <path d="M5 62Q4 54 12 54H78Q86 54 91 49L101 40Q105 37 110 37H189Q197 37 196 45" fill="none" stroke="white" strokeWidth="1.6" opacity=".46" />
      <FolderEmblem url={url} ink={ink} />
    </svg>
  )
}
