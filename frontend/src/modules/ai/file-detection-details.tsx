import { useEffect, useMemo, useState } from 'react'
import { EyeOff } from 'lucide-react'
import { useTimedDetections, type TimedBox } from '@/components/drive/timed-detections'
import type { ImageTaskProps } from '@/lib/detail-box'
import { peopleInvalidatedEvent } from '@/lib/thumbnail-session'
import { AssignFaceDialog, IgnoreFaceDialog, RestoreFaceDialog, type FrameTarget } from './file-frame-actions'
import type { DetectionFrame, DetectionGroup } from './file-image-task-state'
import Thumbnail from './people/thumbnail'

const lowConfidenceThreshold = 0.5
const millisecondsPerSecond = 1000
const timestampDecimalPlaces = 3

type Row = { id: string; isFace: boolean; label: string; low: boolean; frame: DetectionFrame }
type Rows = ReturnType<typeof detectionRows>
type Show = (row: Row) => void

export function detectionRows(groups: DetectionGroup[]) {
  const entries = groups.flatMap(({ isFace, box, frames }, index) => frames.map(frame => ({
    id: `${index}:${frame.frameIndex}`, isFace, label: box.label, frame,
    low: !isFace && box.score < lowConfidenceThreshold,
  }))).sort((left, right) => left.frame.timestampMs - right.frame.timestampMs || left.frame.frameIndex - right.frame.frameIndex)
  return { faces: entries.filter(row => row.isFace), objects: entries.filter(row => !row.isFace && !row.low),
    low: entries.filter(row => row.low) }
}

function frameCount(rows: Row[]) { return new Set(rows.map(row => row.frame.frameIndex)).size }
function description(count: number) { return ` · Detected across ${count} ${count === 1 ? 'frame' : 'frames'}` }
function frameLabel({ frameIndex, timestampMs }: DetectionFrame) {
  return `Frame ${frameIndex + 1} · ${(timestampMs / millisecondsPerSecond).toFixed(timestampDecimalPlaces)} s`
}

function overlayBox(row: Row): TimedBox {
  const { frame, isFace, label } = row
  const faceLabel = frame.person?.ignored ? 'Ignored face' : frame.person?.name ?? label
  return { label: isFace ? faceLabel : label, isFace, box: frame.box, score: frame.score, timestampMs: frame.timestampMs }
}

function DetectionBoxLink({ onClick, label, children }: { onClick: () => void; label: string; children: string }) {
  return <button type="button" className="min-h-5 text-accent underline underline-offset-2" aria-label={label} onClick={onClick}>{children}</button>
}

function ObjectRows({ rows, timed, show }: { rows: Row[]; timed: boolean; show?: Show }) {
  return <ol className="space-y-1.5">{rows.map(row => <li key={row.id} className="flex items-start justify-between gap-2.5">
    <div className="min-w-0">
      {timed && <p className="text-dim">{frameLabel(row.frame)}</p>}
      <p className="font-medium">{row.label}</p>
    </div>
    {show && <DetectionBoxLink onClick={() => show(row)} label={`Show ${row.label}${timed ? ` at ${frameLabel(row.frame)}` : ''}`}>Show</DetectionBoxLink>}
  </li>)}</ol>
}

function Objects({ rows, timed, lowOpen, setLowOpen, show }: { rows: Rows; timed: boolean; lowOpen: boolean; setLowOpen: (value: boolean) => void; show?: Show }) {
  const { objects, low } = rows
  if (!objects.length && !low.length) return null
  return <div>
    <p>Object{timed && <span className="text-dim">{description(frameCount([...objects, ...low]))}</span>}</p>
    <details>
      <summary className="cursor-pointer pb-1 text-dim">View frame details</summary>
      <ObjectRows rows={objects} timed={timed} show={show} />
      {low.length > 0 && <details className="mt-2" open={lowOpen} onToggle={event => setLowOpen(event.currentTarget.open)}>
        <summary className="cursor-pointer text-dim">Low-confidence objects ({low.length})</summary>
        {lowOpen && <ObjectRows rows={low} timed={timed} show={show} />}
      </details>}
    </details>
  </div>
}

type EditMode = 'assign' | 'ignore' | 'restore'
type RowActions = { show?: Show; edit: (target: FrameTarget, mode: EditMode) => void; busy: boolean }

function FaceCrop({ person, frameIndex, name }: { person: DetectionFrame['person']; frameIndex: number; name: string }) {
  const size = 'size-[60px] shrink-0 rounded-lg'
  if (person?.ignored) return <span className={`${size} grid place-items-center bg-inset text-dim`} role="img" aria-label="Ignored face"><EyeOff size={18} aria-hidden="true" /></span>
  if (!person) return <span className={`${size} bg-inset`} aria-hidden="true" />
  const representative = person.representativeFrameIndex !== undefined && person.representativeFrameIndex === frameIndex
  return representative
    ? <Thumbnail id={person.id} alt={`${name} thumbnail`} className={size} />
    : <Thumbnail id={person.id} frameIndex={frameIndex} alt={`${name} thumbnail`} className={size} />
}

function FaceActions({ target, actions, caption, row }: { target?: FrameTarget; actions: RowActions; caption: string; row: Row }) {
  if (target?.ignored) return <button type="button" className="min-h-5 text-accent underline underline-offset-2" disabled={actions.busy}
    onClick={() => actions.edit(target, 'restore')}>Restore</button>
  return <div className="flex flex-col items-end self-start text-right">
    <div className="flex flex-wrap items-baseline justify-end gap-x-1.5">
      {actions.show && <DetectionBoxLink onClick={() => actions.show?.(row)} label={`Show ${caption}`}>Show</DetectionBoxLink>}
      {actions.show && target && <span aria-hidden="true" className="text-dim">·</span>}
      {target && <button type="button" className="min-h-5 whitespace-nowrap text-accent underline underline-offset-2" disabled={actions.busy}
        onClick={() => actions.edit(target, 'assign')}>Assign Face</button>}
    </div>
    {target && <button type="button" className="min-h-5 whitespace-nowrap text-danger hover:underline" disabled={actions.busy}
      onClick={() => actions.edit(target, 'ignore')}>Ignore face</button>}
  </div>
}

function faceName(person: DetectionFrame['person'], fallback: string): string {
  if (person?.ignored) return 'Ignored face'
  return person?.name ?? fallback
}

function faceCaption({ person, frame, timed }: { person: DetectionFrame['person']; frame: DetectionFrame; timed: boolean }): string {
  const label = faceName(person, 'Face')
  return timed ? `${label} at ${frameLabel(frame)}` : label
}

function faceNameClass(person: DetectionFrame['person']): string {
  return person?.name != null ? 'font-medium' : 'text-dim'
}

function faceFrameTarget(person: DetectionFrame['person'], frameIndex: number): FrameTarget | undefined {
  if (!person) return undefined
  return { ...person, frameIndex }
}

function FaceRow({ row, timed, actions }: { row: Row; timed: boolean; actions: RowActions }) {
  const { person, frameIndex } = row.frame
  const name = faceName(person, 'Unnamed face')
  const caption = faceCaption({ person, frame: row.frame, timed })
  return <li key={row.id} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2.5">
    <FaceCrop person={person} frameIndex={frameIndex} name={name} />
    <div className="min-w-0 break-words text-left">
      {timed && <p className="text-dim">{frameLabel(row.frame)}</p>}
      <p className={faceNameClass(person)}>{name}</p>
    </div>
    <FaceActions target={faceFrameTarget(person, frameIndex)} actions={actions} caption={caption} row={row} />
  </li>
}

function Faces({ rows, timed, actions }: { rows: Row[]; timed: boolean; actions: RowActions }) {
  if (!rows.length) return null
  return <div>
    <p>Face{timed && <span className="text-dim">{description(frameCount(rows))}</span>}</p>
    <details open>
      <summary className="cursor-pointer pb-1 text-dim">View frame details</summary>
      <ol className="space-y-1.5">{rows.map(row => <FaceRow key={row.id} row={row} timed={timed} actions={actions} />)}</ol>
    </details>
  </div>
}

function useDetectionOverlay({ rows, showing, onBoxes, activate, lowOpen }: {
  rows: Rows; showing: boolean; onBoxes?: ImageTaskProps['onBoxes']; activate: () => void; lowOpen: boolean
}) {
  const { playable, show, setMarkers } = useTimedDetections()
  const [selected, setSelected] = useState<Row | null>(null)
  const markers = useMemo(() => [...rows.faces, ...rows.objects, ...(lowOpen ? rows.low : [])]
    .filter(row => !row.frame.person?.ignored).sort((left, right) => left.frame.timestampMs - right.frame.timestampMs).map(overlayBox), [rows, lowOpen])
  const visibleRows = [...rows.faces, ...rows.objects, ...(lowOpen ? rows.low : [])]
  const currentSelection = selected ? visibleRows.find(row => row.id === selected.id) : undefined
  useEffect(() => {
    if (!showing || !playable) return
    setMarkers(markers)
    return () => setMarkers([])
  }, [markers, playable, setMarkers, showing])
  useEffect(() => {
    if (!showing || playable || !currentSelection || currentSelection.frame.person?.ignored || !onBoxes) return
    onBoxes([overlayBox(currentSelection)])
    return () => onBoxes([])
  }, [currentSelection, onBoxes, playable, showing])
  const select: Show = row => {
    activate()
    if (playable) show(overlayBox(row), { isolate: true })
    else setSelected(row)
  }
  return { playable, select: playable || onBoxes ? select : undefined }
}

export function DetectionDetails({ groups, multiFrame, showing, onBoxes, activate, onChange, refreshing }: {
  groups: DetectionGroup[]; multiFrame: boolean; showing: boolean; onBoxes?: ImageTaskProps['onBoxes']; activate: () => void; onChange: () => void; refreshing: boolean
}) {
  const [lowOpen, setLowOpen] = useState(false)
  const [modal, setModal] = useState<{ mode: 'ignore' | 'restore' | 'assign'; target: FrameTarget } | null>(null)
  const rows = useMemo(() => detectionRows(groups), [groups])
  const { playable, select } = useDetectionOverlay({ rows, showing, onBoxes, activate, lowOpen })
  const timed = playable || multiFrame
  const close = () => setModal(null)
  const done = () => { close(); onChange() }
  useEffect(() => {
    const invalidate = () => setModal(null)
    window.addEventListener(peopleInvalidatedEvent, invalidate)
    return () => window.removeEventListener(peopleInvalidatedEvent, invalidate)
  }, [])
  function edit(target: FrameTarget, mode: EditMode) {
    setModal({ mode, target })
  }
  return <>
    <Faces rows={rows.faces} timed={timed} actions={{ show: select, edit, busy: refreshing }} />
    <Objects rows={rows} timed={timed} lowOpen={lowOpen} setLowOpen={setLowOpen} show={select} />
    {modal?.mode === 'assign' && <AssignFaceDialog target={modal.target} onClose={close} onDone={done} />}
    {modal?.mode === 'ignore' && <IgnoreFaceDialog target={modal.target} onClose={close} onDone={done} />}
    {modal?.mode === 'restore' && <RestoreFaceDialog target={modal.target} onClose={close} onDone={done} />}
  </>
}
