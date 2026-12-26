import { useEffect, useMemo, useState } from 'react'
import { Check, ChevronDown, Copy, RefreshCw, Tags, ScanText, Scan, Layers, Eye, EyeOff, Captions } from 'lucide-react'
import { formatDate } from '@/lib/api'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { boxColor, type ImageTaskProps, type DetailBox } from '@/lib/detail-box'
import { jobStatusLabels, jobStatusText, jobModelText, type Task } from './machine-learning'
import { taskName } from './task-names'
import { detectionTask, displayBoxes, jobMessage, sectionOrder, taskSections, useFileImageTaskState, type DetectionGroup, type DisplayJob, type Output, type TaskSection } from './file-image-task-state'

const icons = new Map<Task, typeof Tags>([
  ['image.classification', Tags], ['image.ocr', ScanText], ['image.caption', Captions],
  [detectionTask, Scan], ['image.embedding', Layers],
])
const statusLabels = new Map<string, string>(Object.entries(jobStatusLabels))
const sectionName = (task: Task) => task === detectionTask ? 'Face & object detection' : taskName(task)
const matchScoreSignificantDigits = 3
const matchScore = (score: number) => Number(score.toPrecision(matchScoreSignificantDigits)).toString()
const percent = (score: number) => score.toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 1 })

function Ocr({ text }: { text: string }) {
  const [feedback, setFeedback] = useState('')
  async function copy() {
    try { await navigator.clipboard.writeText(text); setFeedback('Copied') }
    catch { setFeedback('Select the text to copy it manually.') }
  }
  if (!text) return <p>No text detected.</p>
  return <div className="rounded-lg bg-inset p-3">
    <button className="float-right ml-2 p-1" type="button" aria-label="Copy recognized text" title="Copy text" onClick={() => { void copy() }}><Copy size={16} /></button>
    <p dir="auto" className="whitespace-pre-wrap select-text">{text}</p>
    {feedback && <p className="mt-1 text-xs text-dim" role="status">{feedback}</p>}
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

function BoxToggle({ showing, toggle }: Pick<BoxToggleProps, 'showing' | 'toggle'>) {
  const Icon = showing ? EyeOff : Eye
  return <button type="button" className="flex items-center gap-1.5 text-accent underline underline-offset-2" aria-pressed={showing} onClick={toggle}><Icon size={15}/>{showing ? 'Hide boxes' : 'Show on image'}</button>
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

function DetectionRows({ groups, showing, offset, multiFrame }: { groups: DetectionGroup[]; showing: boolean; offset: number; multiFrame: boolean }) {
  return <ul className="max-h-60 space-y-1 overflow-y-auto">
    {numberedBoxes(groups, group => group.box).map(({ item: { frames }, object, index, key }) => {
      return <li key={key}>
        <div className="flex items-center gap-2">
          {showing && <BoxNumber index={offset + index} />}
          <span>{object.label}</span><span className="ml-auto text-dim tabular-nums">{percent(object.score)}</span>
        </div>
        {multiFrame && frames.size > 0 && <div className="text-xs text-dim">
          <p>Detected in {frames.size} {frames.size === 1 ? 'frame' : 'frames'}</p>
          <details><summary className="cursor-pointer">View frame details</summary>
            {[...frames.values()].sort((left, right) => left.frameIndex - right.frameIndex).map(frame =>
              <p key={frame.frameIndex}>Frame {frame.frameIndex + 1} · {percent(frame.score)}</p>)}
          </details>
        </div>}
      </li>
    })}
  </ul>
}

function DetectionResult({ groups, onBoxes, showing, toggle, multiFrame }: BoxToggleProps & { groups: DetectionGroup[]; multiFrame: boolean }) {
  const [lowOpen, setLowOpen] = useState(false)
  const { high, low } = useMemo(() => ({
    high: groups.filter(group => !isLowConfidence(group)), low: groups.filter(isLowConfidence),
  }), [groups])
  const boxes = useMemo(() => [...high, ...(lowOpen ? low : [])].map(group => group.box), [high, low, lowOpen])
  useBoxOverlay({ boxes, showing, onBoxes })
  return <>
    {high.length > 0 && <DetectionRows groups={high} showing={showing} offset={0} multiFrame={multiFrame} />}
    {low.length > 0 && <div>
      <button type="button" aria-expanded={lowOpen} className="text-xs text-accent underline underline-offset-2" onClick={() => setLowOpen(!lowOpen)}>
        Low-confidence objects ({low.length})
      </button>
      {lowOpen && <DetectionRows groups={low} showing={showing} offset={high.length} multiFrame={multiFrame} />}
    </div>}
    {onBoxes && (boxes.length > 0 || showing) && <BoxToggle showing={showing} toggle={toggle} />}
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

function MergedResult({ merged, now, overlay }: { merged: NonNullable<TaskSection['merged']>; now: number; overlay: Overlay }) {
  const { jobs, groups, output, missingBoxes } = merged
  return <div className="space-y-2 pb-3 pl-6">
    <DetectionResult groups={groups} multiFrame={overlay.multiFrame} onBoxes={overlay.onBoxes} showing={overlay.active === output} toggle={() => overlay.toggle(output)}/>
    {missingBoxes > 0 && <p>Faces without boxes: {missingBoxes}</p>}
    {output.objects.length === 0 && missingBoxes === 0 && jobs.every(job => job.output) && <p>No faces or objects detected.</p>}
    {jobs.filter(job => !job.output).map(job => <p key={job.id}>{taskName(job.task)}: {jobMessage(job, now)}</p>)}
    <details className="text-xs text-dim"><summary className="cursor-pointer">Model details</summary>
      {jobs.map(job => <div key={job.id} className="mt-2">
        <p>{job.task === 'face.analysis' ? 'Faces' : 'Objects'} · {jobModelText(job)} · {jobStatusText(job, now)}</p>
        <p>Attempts: {job.attempt} · {formatDate(job.updatedAt)}</p>
      </div>)}
    </details>
  </div>
}

function hasActiveResult({ merged, jobs }: TaskSection, active: Output | null) {
  return merged ? active === merged.output : jobs.some(job => job.output === active)
}

function TaskResultSection({ section, now, expanded, toggle, overlay }: {
  section: TaskSection; now: number; expanded: boolean | undefined; toggle: (open: boolean) => void; overlay: Overlay
}) {
  const { task, state, statusJob } = section
  const completed = state === 'completed'
  const open = expanded ?? (completed && (task === 'image.classification' || task === 'image.ocr'))
  const Icon = icons.get(task) ?? Scan
  const label = statusJob ? jobStatusText(statusJob, now) : statusLabels.get(state)
  return <section className="border-t border-line">
    <button type="button" aria-expanded={open} className="flex w-full items-center gap-2 py-3 text-left" onClick={() => toggle(open)}>
      <Icon size={16} className="shrink-0 text-accent"/><span className="grow font-semibold">{sectionName(task)}</span>
      {completed ? <Check aria-label="Completed" size={15} className="text-accent"/> : <span className="text-xs text-dim">{label}</span>}
      <ChevronDown className={open ? 'shrink-0 rotate-180' : 'shrink-0'} size={15}/>
    </button>
    {open && <TaskResultBody section={section} now={now} overlay={overlay} />}
  </section>
}

function TaskResultBody({ section: { jobs, merged, task }, now, overlay }: { section: TaskSection; now: number; overlay: Overlay }) {
  if (jobs.length === 0) return <p className="pb-3 pl-6 text-dim">No results yet.</p>
  if (merged) return <MergedResult merged={merged} now={now} overlay={overlay} />
  return jobs.map(job => <JobResult key={job.id} job={job} task={task} now={now} overlay={overlay} />)
}

export function FileImageTasks({ fileId, onBoxes }: ImageTaskProps) {
  const { active, setActive, rows, status, now, multiFrame, refresh } = useFileImageTaskState(fileId)
  const [expanded, setExpanded] = useState<ReadonlyMap<Task, boolean>>(() => new Map())
  const sections = useMemo(() => taskSections(rows), [rows])
  const overlay: Overlay = {
    active, multiFrame, onBoxes: multiFrame ? undefined : onBoxes,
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
    {status === 'ready' && multiFrame && <p className="pb-2 text-xs text-dim">Results combine sampled frames. Boxes are hidden because positions change during playback.</p>}
    {status === 'ready' && sections.map(section => <TaskResultSection key={section.task} section={section} now={now}
      expanded={expanded.get(section.task)} toggle={open => toggleSection(section, open)} overlay={overlay} />)}
  </div>
}
