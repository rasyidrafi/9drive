import { useEffect, useMemo, useState } from 'react'
import { Check, ChevronDown, Copy, RefreshCw, Tags, ScanText, Scan, Layers, Eye, EyeOff, Captions } from 'lucide-react'
import { useToast } from '@/components/ui/toast'
import { formatDate } from '@/lib/api'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { useTimedDetections, type TimedBox } from '@/components/drive/timed-detections'
import { boxColor, type ImageTaskProps, type DetailBox } from '@/lib/detail-box'
import { jobStatusLabels, jobStatusText, jobModelText, type Task } from './machine-learning'
import { taskName } from './task-names'
import { detectionTask, displayBoxes, jobMessage, sectionOrder, taskSections, useFileImageTaskState, type DetectionFrame, type DetectionGroup, type DisplayJob, type Output, type TaskSection } from './file-image-task-state'

const icons = new Map<Task, typeof Tags>([
  ['image.classification', Tags], ['image.ocr', ScanText], ['image.caption', Captions],
  [detectionTask, Scan], ['image.embedding', Layers],
])
const statusLabels = new Map<string, string>(Object.entries(jobStatusLabels))
function sectionName(task: Task, video = false) {
  if (task !== detectionTask) return taskName(task)
  return video ? 'Face detection' : 'Face & object detection'
}
const matchScoreSignificantDigits = 3
const matchScore = (score: number) => Number(score.toPrecision(matchScoreSignificantDigits)).toString()
const percent = (score: number) => score.toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 1 })

function Ocr({ text }: { text: string }) {
  const { toast, notify } = useToast()
  const [feedback, setFeedback] = useState('')
  async function copy() {
    setFeedback('')
    try { await navigator.clipboard.writeText(text); notify('Text copied.') }
    catch { setFeedback('Select the text to copy it manually.') }
  }
  if (!text) return <p>No text detected.</p>
  return <div className="rounded-lg bg-inset p-3">
    <button className="float-right ml-2 p-1" type="button" aria-label="Copy recognized text" title="Copy text" onClick={() => { void copy() }}><Copy size={16} /></button>
    <p dir="auto" className="whitespace-pre-wrap select-text">{text}</p>
    {toast}
    {feedback && <p className="mt-1 text-xs text-dim" role="alert">{feedback}</p>}
  </div>
}

function numberedBoxes<Item>(items: Item[], getBox: (item: Item) => DetailBox) {
  const occurrences = new Map<string, number>()
  return items.map((item, index) => {
    const object = getBox(item)
    const identity = JSON.stringify([object.label, object.box, object.score])
    const occurrence = (occurrences.get(identity) ?? 0) + 1
    occurrences.set(identity, occurrence)
    return { item, object, index, key: `${identity}:${occurrence}` }
  })
}

type BoxToggleProps = { onBoxes?: ImageTaskProps['onBoxes']; showing: boolean; toggle: () => void }

function BoxToggle({ showing, toggle, timed }: Pick<BoxToggleProps, 'showing' | 'toggle'> & { timed?: boolean }) {
  const Icon = showing ? EyeOff : Eye
  const showLabel = timed ? 'Show boxes' : 'Show on image'
  return <button type="button" className="flex items-center gap-1.5 text-accent underline underline-offset-2" aria-pressed={showing} onClick={toggle}><Icon size={15}/>{showing ? 'Hide boxes' : showLabel}</button>
}

function BoxNumber({ index }: { index: number }) {
  return <span className="min-w-5 rounded px-1 text-center text-xs font-semibold leading-5"
    style={{ background: boxColor(index), color: '#10241e' }}>{index + 1}</span>
}

function useBoxOverlay({ boxes, showing, onBoxes }: Omit<BoxToggleProps, 'toggle'> & { boxes: DetailBox[] }) {
  useEffect(() => {
    if (!showing || !onBoxes) return
    onBoxes(boxes)
    return () => onBoxes([])
  }, [showing, boxes, onBoxes])
}

function Result({ output, onBoxes, showing, toggle }: BoxToggleProps & { output: Output }) {
  const boxes = useMemo(() => displayBoxes(output), [output])
  useBoxOverlay({ boxes, showing, onBoxes })
  if ('caption' in output) return <p dir="auto" className="select-text">{output.caption}</p>
  if ('dimensions' in output) return <p>{output.dimensions} dimensions · Image embedding generated</p>
  if ('labels' in output) return <><p className="text-xs text-dim">Raw match scores, not detection confidence.</p><ul className="flex flex-wrap gap-1.5">
    {output.labels.map(root => <li key={root.label} className="rounded-md bg-selected px-2 py-1 text-accent">
      <span className="font-medium">{root.label}</span> {matchScore(root.score)}
      {root.children?.map(child => <div key={child.label} className="text-xs">› {child.label} {matchScore(child.score)}</div>)}
    </li>)}
  </ul></>
  return <>
    {'text' in output && <Ocr text={output.text} />}
    {boxes.length > 0 && <><ul className="max-h-60 space-y-1 overflow-y-auto">{numberedBoxes(boxes, box => box).map(({ object, index, key }) => <li key={key} className="flex items-center gap-2">
    {showing && <BoxNumber index={index} />}
    <span>{object.label}</span><span className="ml-auto text-dim tabular-nums">{percent(object.score)}</span>
  </li>)}</ul>
    {onBoxes && <BoxToggle showing={showing} toggle={toggle} />}</>}
  </>
}

const lowConfidenceThreshold = 0.5
const isLowConfidence = ({ isFace, box }: DetectionGroup) => !isFace && box.score < lowConfidenceThreshold

const millisecondsPerSecond = 1000
const timestampDecimalPlaces = 3

function timedBox(group: DetectionGroup, frame: DetectionFrame): TimedBox {
  return { label: group.box.label, isFace: group.isFace, box: frame.box, score: frame.score, timestampMs: frame.timestampMs }
}

type ShowFrame = (box: TimedBox) => void

function FrameDetails({ group, show }: { group: DetectionGroup; show?: ShowFrame }) {
  const { frames } = group
  return <div className="text-xs text-dim">
    <p>Detected in {frames.length} {frames.length === 1 ? 'frame' : 'frames'}</p>
    <details><summary className="cursor-pointer">View frame details</summary>
      {frames.map(frame => {
        const time = `${(frame.timestampMs / millisecondsPerSecond).toFixed(timestampDecimalPlaces)} s`
        return <p key={frame.frameIndex} className="flex items-center gap-2">
          <span>Frame {frame.frameIndex + 1} · {time} · {percent(frame.score)}</span>
          {show && <button type="button" className="ml-auto text-accent underline underline-offset-2"
            aria-label={`Show ${group.box.label} at ${time}`} onClick={() => show(timedBox(group, frame))}>Show</button>}
        </p>
      })}
    </details>
  </div>
}

type DetectionRowsProps = {
  groups: DetectionGroup[]; showing: boolean; offset: number; multiFrame: boolean; show?: ShowFrame
}

function DetectionRows({ groups, showing, offset, multiFrame, show }: DetectionRowsProps) {
  if (!groups.length) return null
  return <ul className="max-h-60 space-y-1 overflow-y-auto">
    {numberedBoxes(groups, group => group.box).map(({ item, object, index, key }) => {
      return <li key={key}>
        <div className="flex items-center gap-2">
          {showing && <BoxNumber index={offset + index} />}
          <span>{object.label}</span><span className="ml-auto text-dim tabular-nums">{percent(object.score)}</span>
        </div>
        {(multiFrame || show) && item.frames.length > 0 && <FrameDetails group={item} show={show} />}
      </li>
    })}
  </ul>
}

function LowConfidenceRows({ disclosed, changeDisclosure, ...rows }: DetectionRowsProps & {
  disclosed: boolean; changeDisclosure: (open: boolean) => void
}) {
  if (!rows.groups.length) return null
  return <div>
    <button type="button" aria-expanded={disclosed} className="text-xs text-accent underline underline-offset-2" onClick={() => changeDisclosure(!disclosed)}>
      Low-confidence objects ({rows.groups.length})
    </button>
    {disclosed && !rows.show && <DetectionRows {...rows} />}
  </div>
}

function timelineRows(groups: DetectionGroup[]) {
  const samples = groups.flatMap(group => group.frames.map(frame => ({ group, frame })))
  samples.sort((left, right) => left.frame.timestampMs - right.frame.timestampMs)
  // WHY: Interleaved tracks need separate runs so successive Show actions never seek backwards.
  const rows: DetectionGroup[] = []
  let previous: DetectionGroup | undefined
  for (const { group, frame } of samples) {
    const last = rows.at(-1)
    if (last && previous === group) last.frames.push(frame)
    else rows.push({ ...group, frames: [frame] })
    previous = group
  }
  return rows.concat(groups.filter(group => !group.frames.length))
}

function useDetectionBoxes(groups: DetectionGroup[]) {
  const [lowOpen, setLowOpen] = useState(false)
  const { playable, setMarkers, show, enabled, setEnabled } = useTimedDetections()
  const { high, low } = useMemo(() => ({
    high: groups.filter(group => !isLowConfidence(group)), low: groups.filter(isLowConfidence),
  }), [groups])
  const visible = useMemo(() => lowOpen ? [...high, ...low] : high, [high, low, lowOpen])
  const rows = useMemo(() => playable ? timelineRows(visible) : high, [playable, visible, high])
  const boxes = useMemo(() => visible.map(group => group.box), [visible])
  const markers = useMemo(() => playable ? rows.flatMap(group => group.frames.map(frame => timedBox(group, frame))) : [], [playable, rows])
  useEffect(() => {
    if (!playable) return
    setMarkers(markers)
    return () => setMarkers([])
  }, [playable, markers, setMarkers])
  return { rows, low, boxes, lowOpen, setLowOpen, playable, markers, showFrame: playable ? show : undefined, enabled: enabled && markers.length > 0, setEnabled }
}

function DetectionResult({ groups, onBoxes, showing, toggle, multiFrame, open }: BoxToggleProps & {
  groups: DetectionGroup[]; multiFrame: boolean; open: boolean
}) {
  const { rows, low, boxes, lowOpen, setLowOpen, playable, markers, showFrame, enabled, setEnabled } = useDetectionBoxes(groups)
  const showStatic = showing && !playable
  useBoxOverlay({ boxes, showing: showStatic, onBoxes })
  if (!open) return null
  const active = playable ? enabled : showing
  const hasBoxes = playable ? markers.length > 0 : boxes.length > 0
  const canToggle = playable || Boolean(onBoxes)
  return <>
    <DetectionRows groups={rows} showing={showStatic} offset={0} multiFrame={multiFrame} show={showFrame} />
    <LowConfidenceRows groups={low} showing={showStatic} offset={rows.length} multiFrame={multiFrame}
      show={showFrame} disclosed={lowOpen} changeDisclosure={setLowOpen} />
    {canToggle && (hasBoxes || active) && <BoxToggle timed={playable} showing={active} toggle={playable ? () => setEnabled(!enabled) : toggle} />}
  </>
}

function FileTasksLoading() {
  return <LoadingRegion label="Loading AI results…">
    <div className="flex h-[47px] items-center justify-between pr-2">
      <Bone w="48%" h={12} /><Bone w={15} h={15} />
    </div>
    {sectionOrder.map(task => <div key={task} className="flex h-11 items-center gap-2 border-t border-line">
      <Bone w={16} h={16} />
      <div className="grow"><Bone w={`${sectionName(task).length}ch`} h={13} /></div>
      <Bone w={15} h={15} /><Bone w={15} h={15} />
    </div>)}
  </LoadingRegion>
}

type Overlay = { active: Output | null; multiFrame: boolean; onBoxes?: ImageTaskProps['onBoxes']; toggle: (output: Output) => void }

function JobResult({ job, task, now, overlay }: { job: DisplayJob; task: Task; now: number; overlay: Overlay }) {
  const { output } = job
  return <div className="space-y-2 pb-3 pl-6">
    {output ? <Result output={output} onBoxes={overlay.onBoxes} showing={overlay.active === output}
      toggle={() => overlay.toggle(output)}/> : <p>{jobMessage(job, now)}</p>}
    <details className="text-xs text-dim"><summary className="cursor-pointer">{jobModelText(job)} · {jobStatusText(job, now)}</summary>
      <p>Attempts: {job.attempt} · {formatDate(job.updatedAt)}{task === 'image.classification' && ` · Taxonomy v${job.taxonomyVersion}`}</p>
    </details>
  </div>
}

function MergedResult({ merged, now, overlay, open }: { merged: NonNullable<TaskSection['merged']>; now: number; overlay: Overlay; open: boolean }) {
  const { jobs, output } = merged
  const { video } = useTimedDetections()
  return <div className="space-y-2 pb-3 pl-6" hidden={!open}>
    <DetectionResult groups={output.detections} multiFrame={overlay.multiFrame} open={open} onBoxes={overlay.onBoxes} showing={overlay.active === output} toggle={() => overlay.toggle(output)}/>
    {open && <>
    {jobs.length === 0 && <p>No results yet.</p>}
    {jobs.length > 0 && output.detections.length === 0 && jobs.every(job => job.output) && <p>{video ? 'No faces detected.' : 'No faces or objects detected.'}</p>}
    {jobs.filter(job => !job.output).map(job => <p key={job.id}>{taskName(job.task)}: {jobMessage(job, now)}</p>)}
    <details className="text-xs text-dim"><summary className="cursor-pointer">Model details</summary>
      {jobs.map(job => <div key={job.id} className="mt-2">
        <p>{job.task === 'face.analysis' ? 'Faces' : 'Objects'} · {jobModelText(job)} · {jobStatusText(job, now)}</p>
        <p>Attempts: {job.attempt} · {formatDate(job.updatedAt)}</p>
      </div>)}
    </details></>}
  </div>
}

function hasActiveResult({ merged, jobs }: TaskSection, active: Output | null) {
  return merged ? active === merged.output : jobs.some(job => job.output === active)
}

function TaskResultSection({ section, now, expanded, toggle, overlay }: {
  section: TaskSection; now: number; expanded: boolean | undefined; toggle: (open: boolean) => void; overlay: Overlay
}) {
  const { task, state, statusJob } = section
  const { video } = useTimedDetections()
  const completed = state === 'completed'
  const open = expanded ?? (completed && (task === 'image.classification' || task === 'image.ocr'))
  const Icon = icons.get(task) ?? Scan
  const label = statusJob ? jobStatusText(statusJob, now) : statusLabels.get(state)
  return <section className="border-t border-line">
    <button type="button" aria-expanded={open} className="flex w-full items-center gap-2 py-3 text-left" onClick={() => toggle(open)}>
      <Icon size={16} className="shrink-0 text-accent"/><span className="grow font-semibold">{sectionName(task, video)}</span>
      {completed ? <Check aria-label="Completed" size={15} className="text-accent"/> : <span className="text-xs text-dim">{label}</span>}
      <ChevronDown className={open ? 'shrink-0 rotate-180' : 'shrink-0'} size={15}/>
    </button>
    {section.merged ? <MergedResult merged={section.merged} open={open} now={now} overlay={overlay} />
      : open && <TaskResultBody section={section} now={now} overlay={overlay} />}
  </section>
}

function TaskResultBody({ section: { jobs, task }, now, overlay }: { section: TaskSection; now: number; overlay: Overlay }) {
  if (jobs.length === 0) return <p className="pb-3 pl-6 text-dim">No results yet.</p>
  return jobs.map(job => <JobResult key={job.id} job={job} task={task} now={now} overlay={overlay} />)
}

export function FileImageTasks({ fileId, onBoxes }: ImageTaskProps) {
  const { active, setActive, rows, status, now, multiFrame, refresh } = useFileImageTaskState(fileId)
  const { playable } = useTimedDetections()
  const [expanded, setExpanded] = useState<ReadonlyMap<Task, boolean>>(() => new Map())
  const sections = useMemo(() => taskSections(rows), [rows])
  const overlay: Overlay = {
    active, multiFrame, onBoxes: multiFrame || playable ? undefined : onBoxes,
    toggle: output => setActive(active === output ? null : output),
  }
  function toggleSection(section: TaskSection, open: boolean) {
    if (open && hasActiveResult(section, active)) setActive(null)
    setExpanded(previous => new Map(previous).set(section.task, !open))
  }
  if (status === 'loading') return <FileTasksLoading />
  return <div className="text-[13px] [overflow-wrap:anywhere]">
    <div className="flex items-center justify-between py-2 text-xs text-dim">
      <span role="status">{status === 'failed' ? 'Could not load results.' : `${rows.filter(row => row.status === 'completed').length} of ${rows.length} tasks completed`}</span>
      <button type="button" className="p-2" title="Refresh results" aria-label="Refresh results" onClick={refresh}><RefreshCw size={15}/></button>
    </div>
    {status === 'ready' && sections.map(section => <TaskResultSection key={section.task} section={section} now={now}
      expanded={expanded.get(section.task)} toggle={open => toggleSection(section, open)} overlay={overlay} />)}
  </div>
}
