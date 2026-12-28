import { useRef, useState } from 'react'
import { EllipsisVertical, ImagePlus } from 'lucide-react'
import { FileThumbnail } from '@/components/drive/FileThumbnail'
import { ActionMenu } from '@/components/ui/action-menu'
import { PrivateThumbnail } from '@/components/ui/private-thumbnail'
import { galleryDateInfo } from '@/lib/gallery'
import type { AlbumFile, Face, Person, Run } from './api'
import type { PeopleCollections } from './people-collections'
import { ActionDialog } from './person-dialogs'
import Thumbnail from './thumbnail'
import './album.css'

function coverAction(face: Face | undefined) {
  if (face === undefined || face.personId === null || face.personId === '') return null
  return { type: 'cover' as const, personId: face.personId, faceId: face.id }
}

function fileAspectRatio(file: AlbumFile | undefined) {
  const width = file?.mediaWidth
  const height = file?.mediaHeight
  return width != null && height != null && width > 0 && height > 0 ? `${width} / ${height}` : undefined
}

export function AlbumCoverButton({ faces, person, run, busy, onDone, onOpenChange, iconOnly = false }: {
  faces: Face[]; person: Person; run: Run; busy: boolean; onDone?: () => void; onOpenChange?: (open: boolean) => void; iconOnly?: boolean
}) {
  const eligible = faces.filter(face => face.personId !== null && person.clusterIds.includes(face.personId))
  const [open, setOpen] = useState(false)
  const [chosen, setChosen] = useState<string | null>(null)
  const saved = useRef(false)
  const face = eligible.length === 1 ? eligible[0] : eligible.find(item => item.id === chosen)
  return <>
    <button type="button" className={iconOnly ? 'media-tool' : 'flex min-h-10 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm font-medium hover:bg-inset'}
      title="Set as cover" aria-label="Set as cover" disabled={busy || eligible.length === 0} onClick={() => { saved.current = false; setOpen(true); onOpenChange?.(true) }}>
      <ImagePlus size={16} aria-hidden="true" />{!iconOnly && 'Set as cover'}
    </button>
    {open &&
      <ActionDialog title="Set as cover" description="Choose the face to use as this person’s cover." submit="Set as cover"
        action={coverAction(face)} run={async action => {
          const ok = await run(action)
          saved.current = ok
          return ok
        }}
        busy={busy} onClose={() => {
          setOpen(false)
          onOpenChange?.(false)
          if (saved.current) onDone?.()
        }}>
        <fieldset className="flex flex-wrap gap-3">
          <legend className="text-sm font-semibold">{eligible.length > 1 ? 'Choose a face' : 'Selected face'}</legend>
          {eligible.map((item, index) => <label key={item.id} className="grid w-20 gap-1 text-sm">
            <Thumbnail id={item.id} alt="" className="aspect-square w-full overflow-hidden rounded-lg" />
            <span><input type="radio" name="album-cover-face" checked={face?.id === item.id} onChange={() => setChosen(item.id)} /> Face {index + 1}</span>
          </label>)}
        </fieldset>
      </ActionDialog>
    }
  </>
}

export function AlbumGrid({ data, person, run, busy }: { data: PeopleCollections; person: Person; run: Run; busy: boolean }) {
  const [menu, setMenu] = useState<{ fileId: string; left: number; top: number } | null>(null)
  const [coverOpen, setCoverOpen] = useState(false)
  const files = new Map((data.faces.data?.files ?? []).map(file => [file.id, file]))
  const days = new Map<string, { label: string; groups: typeof data.derived.fileGroups }>()
  for (const group of data.derived.fileGroups) {
    const file = files.get(group.fileId)
    const info = galleryDateInfo(file ?? { createdAt: group.faces[0]?.date ?? '' })
    const day = days.get(info.day) ?? { label: info.label, groups: [] }
    day.groups.push(group)
    days.set(info.day, day)
  }
  return <div className="album-days">{Array.from(days, ([key, day]) => <section key={key}>
    <h2 className="mb-3 text-base font-semibold">{day.label}</h2>
    <div className="album-grid">{day.groups.map(group => {
      const file = files.get(group.fileId)
      const aspectRatio = fileAspectRatio(file)
      return <article key={group.fileId} className="album-tile" style={{ aspectRatio: aspectRatio ?? '1 / 1' }}>
        <button type="button" data-photo={group.fileId} className="album-photo"
          aria-label={`View ${file?.name ?? 'photo'}`} onClick={() => data.viewer.openPhoto(group.fileId)}>
          {file ? <FileThumbnail file={file} /> : <PrivateThumbnail path={`/files/${encodeURIComponent(group.fileId)}/thumbnail`} alt="" fallback={<span />} />}
        </button>
        <button type="button" className="album-menu-button" aria-label={`Actions for ${file?.name ?? 'photo'}`} onClick={event => {
          const rect = event.currentTarget.getBoundingClientRect()
          setMenu({ fileId: group.fileId, left: rect.left, top: rect.bottom })
        }}><EllipsisVertical size={18} aria-hidden="true" /></button>
        {menu?.fileId === group.fileId && <ActionMenu x={menu.left} y={menu.top} label="Photo actions" onClose={() => {
          if (!coverOpen) setMenu(null)
        }}>
          <AlbumCoverButton faces={group.faces} person={person} run={run} busy={busy} onOpenChange={setCoverOpen} onDone={() => setMenu(null)} />
        </ActionMenu>}
      </article>
    })}</div>
  </section>)}</div>
}
