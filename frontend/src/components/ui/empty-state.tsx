import { useId, type ReactNode } from 'react'
import { Image, Search, Star, Trash2, Share2, Users, ScanFace, Server, ListChecks, Tags } from 'lucide-react'
import './empty-state.css'

const icons = { gallery: Image, search: Search, starred: Star, trash: Trash2, shared: Share2, people: Users, indexing: ScanFace, workers: Server, jobs: ListChecks, labels: Tags }
type Illustration = 'folder' | keyof typeof icons
const illustrationIcons = new Map(Object.entries(icons))

type EmptyStateProps = {
  illustration: Illustration
  title: string
  description: string
  action?: ReactNode
}

function Artwork({ kind }: { kind: Illustration }) {
  const id = useId()
  const fill = `url(#${id})`
  const Icon = illustrationIcons.get(kind)
  return (
    <svg aria-hidden="true" width="170" height="120" viewBox="0 0 190 132" fill="none" strokeLinejoin="round" strokeLinecap="round">
      <defs>
        <linearGradient id={id} x2="0" y2="1">
          <stop stopColor="#acd0ab" /><stop offset="1" stopColor="#77a982" />
        </linearGradient>
      </defs>
      <ellipse cx="95" cy="117" rx="66" ry="6" fill="#173f3020" />
      <path d="M27 79C9 64 18 34 41 36S64 7 91 14s32 23 57 19 35 26 17 45" stroke="var(--accent)" opacity=".45" strokeWidth="1.4" strokeDasharray="3 5" />
      <g fill="#d5a448">
        <path d="M32 15q1 8 8 9-7 1-8 9-1-8-8-9 7-1 8-9M163 74q1 7 7 8-6 1-7 8-1-7-7-8 6-1 7-8" />
        <circle cx="143" cy="15" r="3" />
      </g>
      <circle cx="18" cy="91" r="2.7" fill="#78a681" />
      {Icon ? <>
        <rect transform="rotate(10 95 69)" x="53" y="28" width="92" height="85" rx="9" fill="#edcb80" stroke="#a8894f" />
        <g transform="rotate(-7 95 69)">
          <rect x="49" y="24" width="92" height="88" rx="10" fill="#fffdf6" stroke="#8ba18f" />
          <rect x="56" y="31" width="78" height="74" rx="6" fill={fill} />
          <Icon x={69} y={42} size={52} color="#214d37" strokeWidth={1.55} fill={kind === 'starred' ? '#ffdb83' : 'none'} />
        </g>
      </> : <>
        <path d="M32 48q0-7 7-7h34l11 11h59q8 0 8 8v47H32Z" fill="#508365" stroke="#3d7154" />
        <rect transform="rotate(9 102 52)" x="71" y="27" width="71" height="69" rx="5" fill="#f1cd80" stroke="#b39351" />
        <g transform="rotate(-8 90 53)">
          <path d="M57 24q0-5 5-5h46l17 17v57H57Z" fill="#fffdf6" stroke="#a7b4a2" />
          <path d="M108 19v17h17" fill="#e2ecdc" stroke="#a7b4a2" />
          <path d="M69 35h25m-25 8h35m-35 8h23" stroke="#b3c9b3" strokeWidth="3" />
        </g>
        <path d="M31 73q-1-6 6-6h43q5 0 9-4l6-6q3-3 8-3h49q6 0 5 7l-8 48q-1 7-8 7H45q-7 0-8-7Z" fill={fill} stroke="#588769" strokeWidth="1.4" />
        <path d="M34 72q0-3 4-3h41q7 0 11-4l8-8h54" stroke="#dcebd8" />
        <path d="M85 89h18m-9-9v18" stroke="#315d47" strokeWidth="3" />
      </>}
    </svg>
  )
}

export function CompactEmptyState({ illustration, title, description }: Omit<EmptyStateProps, 'action' | 'description'> & { description?: string }) {
  const Icon = illustrationIcons.get(illustration)
  const hasDescription = (description ?? '') !== ''
  if (!hasDescription && Icon) return <div role="status" className="flex items-center gap-2 text-[13px] text-dim">
    <Icon size={15} aria-hidden="true" />{title}
  </div>
  return <div role="status" className="flex flex-col items-center px-3 py-5 text-center text-balance [&>svg]:mb-2 [&>svg]:h-14 [&>svg]:w-20">
    <Artwork kind={illustration} />
    <strong className="font-semibold">{title}</strong>
    {hasDescription && <p className="mt-1 max-w-sm text-[13px] text-dim">{description}</p>}
  </div>
}

export function EmptyState({ illustration, title, description, action }: EmptyStateProps) {
  return (
    <div className="folio-empty">
      <Artwork kind={illustration} />
      <div role="status">
        <h2>{title}</h2>
        <p>{description}</p>
      </div>
      {Boolean(action) ? <div className="folio-empty-action">{action}</div> : action}
    </div>
  )
}
