import { Select } from '@/components/ui/select'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, Copy, RefreshCw, Tags, ScanText, Scan, ScanFace, Layers, Eye, EyeOff, Captions } from 'lucide-react'
import { useToast } from '@/components/ui/toast'
import { formatDate } from '@/lib/api'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { useTimedDetections } from '@/components/drive/timed-detections'
import { boxColor, type ImageTaskProps, type DetailBox } from '@/lib/detail-box'
import { jobStatusText, jobModelText, publishedModelText, type Task } from './machine-learning'
import { taskName } from './task-names'
import { DetectionDetails } from './file-detection-details'
import { FileImageSimilarity } from './file-image-similarity'
import { displayBoxes, jobMessage, sectionOrder, selectedJob, useFileImageTaskState, type DetectionGroup, type DisplayJob, type Output, type TaskSection } from './file-image-task-state'

const objectDetectionTask = 'image.object_detection'
const faceAnalysisTask = 'face.analysis'

const icons = new Map<Task, typeof Tags>([
  ['image.classification', Tags], ['image.ocr', ScanText], ['image.caption', Captions],
  [objectDetectionTask, Scan], [faceAnalysisTask, ScanFace], ['image.embedding', Layers],
])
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
  if ('labels' in output) return <ul className="flex flex-wrap gap-1.5">
    {output.labels.map(root => <li key={root.label} className="rounded-md bg-selected px-2 py-1 text-accent">
      <span className="font-medium">{root.label}</span> {matchScore(root.score)}
      {root.children?.map(child => <div key={child.label} className="text-xs">› {child.label} {matchScore(child.score)}</div>)}
    </li>)}
  </ul>
  return <>
    {'text' in output && <Ocr text={output.text} />}
    {boxes.length > 0 && <><ul className="max-h-60 space-y-1 overflow-y-auto">{numberedBoxes(boxes, box => box).map(({ object, index, key }) => <li key={key} className="flex items-center gap-2">
    {showing && <BoxNumber index={index} />}
    <span>{object.label}</span><span className="ml-auto text-dim tabular-nums">{percent(object.score)}</span>
  </li>)}</ul>
    {onBoxes && <BoxToggle showing={showing} toggle={toggle} />}</>}
  </>
}

function FileTasksLoading() {
  return <LoadingRegion label="Loading AI results…">
    <div className="flex h-[47px] items-center justify-between pr-2">
      <Bone w="48%" h={12} /><Bone w={15} h={15} />
    </div>
    {sectionOrder.filter(task => task !== faceAnalysisTask).map(task => <div key={task} className="flex h-11 items-center gap-2 border-t border-line">
      <Bone w={16} h={16} />
      <div className="grow"><Bone w={`${(task === objectDetectionTask ? 'Face & object detection' : taskName(task)).length}ch`} h={13} /></div>
      <Bone w={15} h={15} /><Bone w={15} h={15} />
    </div>)}
  </LoadingRegion>
}

type Overlay = { active: string | null; onBoxes?: ImageTaskProps['onBoxes']; select: (id: string | null) => void }

function PublishedOutput({ job, overlay }: { job: DisplayJob; overlay: Overlay }) {
  const { output, resultId } = job
  if (!output || resultId === null) return null
  const showing = overlay.active === resultId
  const controls = {
    showing, onBoxes: job.multiFrame ? undefined : overlay.onBoxes,
    toggle: () => overlay.select(showing ? null : resultId),
  }
  return 'detections' in output ? null : <Result output={output} {...controls} />

}

function ResultDetails({ jobs, now, labelTasks = false }: { jobs: DisplayJob[]; now: number; labelTasks?: boolean }) {
  return <details className="text-xs text-dim"><summary className="cursor-pointer">Result details</summary>
    {jobs.map(job => {
      const publishedModel = publishedModelText(job)
      const attemptModel = jobModelText(job)
      const sameModel = publishedModel === attemptModel
      return <div key={job.id} className="mt-2 space-y-1">
        {labelTasks && <p className="font-semibold text-ink">{taskName(job.task)}{job.profileLabel != null && job.profileLabel !== '' ? ` · ${job.profileLabel}` : ''}</p>}
        {job.published && <>
          <p>Published · {publishedModel} · {formatDate(job.published.completedAt)}{job.task === 'image.classification' && ` · Taxonomy v${job.published.taxonomyVersion}`}</p>
        </>}
        <p>{jobStatusText(job, now)}{!sameModel || !job.published ? ` · ${attemptModel}` : ''} · Attempts: {job.attempt} · {formatDate(job.updatedAt)}</p>
      </div>
    })}
  </details>
}

function JobResult({ job, now, overlay }: { job: DisplayJob; now: number; overlay: Overlay }) {
  const { output, published } = job
  return <div className="space-y-2 pb-3 pl-6">
    {output && published && <>
      <PublishedOutput key={job.resultId} job={job} overlay={overlay} />
      <EmbeddingSimilarity job={job} />
    </>}
    {!output && <p>{jobMessage(job, now)}</p>}
    {output && job.status !== 'completed' && <p role="status">Latest attempt: {jobMessage(job, now)}. The previous result is still shown.</p>}
    <ResultDetails jobs={[job]} now={now} />
  </div>
}

function EmbeddingSimilarity({ job }: { job: DisplayJob }) {
  const { task, profileId, resultId, published } = job
  if (task !== 'image.embedding' || profileId === null || resultId === null || !published) return null
  return <FileImageSimilarity key={resultId} resultId={resultId} profileId={profileId} model={`${published.modelId} · ${published.modelRevision}`} />
}

const mergedDetectionId = 'merged-face-object-detections'

function MergedDetectionSection({ rows, now, overlay, onChange, refreshing }: { rows: TaskSection[]; now: number; overlay: Overlay; onChange: () => void; refreshing: boolean }) {
  const { playable, setEnabled } = useTimedDetections()
  const [expanded, setExpanded] = useState<boolean>()
  const jobs = useMemo(() => rows.filter(row => row.task === objectDetectionTask || row.task === faceAnalysisTask)
    .flatMap(row => row.jobs), [rows])
  const groups = useMemo(() => jobs.flatMap(job => job.output && 'detections' in job.output && job.resultId !== null
    ? job.output.detections : []), [jobs])
  const published = jobs.filter(job => job.output && 'detections' in job.output && job.resultId !== null)
  const open = expanded ?? published.some(job => job.isVideo)
  const showing = overlay.active === mergedDetectionId
  const activated = useRef(false)
  // WHY: Match the manual open so timeline markers appear without a click; boxes stay hidden until a Show action.
  useEffect(() => {
    if (!open || activated.current || !playable || !published.length) return
    activated.current = true
    setEnabled(false)
    overlay.select(mergedDetectionId)
  }, [open, playable, published.length, overlay, setEnabled])
  function toggle() {
    if (open && showing) overlay.select(null)
    if (!open && playable && published.length) {
      activated.current = true
      setEnabled(false)
      overlay.select(mergedDetectionId)
    }
    setExpanded(!open)
  }
  return <section>
    <MergedDetectionHeader jobs={jobs} now={now} open={open} toggle={toggle} />
    {open && <MergedDetectionBody jobs={jobs} groups={groups} published={published} now={now} overlay={overlay} onChange={onChange} refreshing={refreshing} />}
  </section>
}

function detectionStatus({ jobs, task, now }: {
  jobs: DisplayJob[]; task: typeof faceAnalysisTask | typeof objectDetectionTask; now: number
}) {
  const matching = jobs.filter(job => job.task === task)
  if (!matching.length) return null
  const label = task === faceAnalysisTask ? 'Faces' : 'Objects'
  const incomplete = matching.find(job => job.status === 'failed') ?? matching.find(job => job.status !== 'completed')
  const attempt = incomplete ? jobStatusText(incomplete, now).toLowerCase() : null
  if (matching.some(job => job.resultId !== null)) return `${label} published${attempt === null ? '' : ` (job: ${attempt})`}`
  return `${label} ${attempt ?? 'completed'}`
}

function MergedDetectionHeader({ jobs, now, open, toggle }: {
  jobs: DisplayJob[]; now: number; open: boolean; toggle: () => void
}) {
  const status = ([faceAnalysisTask, objectDetectionTask] as const)
    .map(task => detectionStatus({ jobs, task, now })).filter(Boolean).join(' · ')
  return <button type="button" aria-expanded={open} className="flex w-full items-center gap-2 py-3 text-left" onClick={toggle}>
    <Scan size={16} className="shrink-0 text-accent"/><span className="grow font-semibold">Face &amp; object detection</span>
    <span className="text-right text-xs text-dim">{status || 'Not started'}</span>
    <ChevronDown className={open ? 'shrink-0 rotate-180' : 'shrink-0'} size={15}/>
  </button>
}

function MergedDetectionBody({ jobs, groups, published, now, overlay, onChange, refreshing }: {
  jobs: DisplayJob[]; groups: DetectionGroup[]; published: DisplayJob[]; now: number; overlay: Overlay; onChange: () => void; refreshing: boolean
}) {
  const showing = overlay.active === mergedDetectionId
  const multiFrame = published.some(job => job.multiFrame)
  const hasObjects = published.some(job => job.task === objectDetectionTask)
  const hasFaces = published.some(job => job.task === faceAnalysisTask)
  const emptyLabel = hasObjects ? hasFaces ? 'No faces or objects detected.' : 'No objects detected.' : 'No faces detected.'
  const activate = () => overlay.select(mergedDetectionId)
  return <div className="space-y-2 pb-3 pl-6">
    {groups.length > 0 ? <DetectionDetails groups={groups} multiFrame={multiFrame} onBoxes={overlay.onBoxes}
      showing={showing} activate={activate} onChange={onChange} refreshing={refreshing} />
      : published.length > 0 ? <p>{emptyLabel}</p> : !jobs.length ? <p className="text-dim">No results yet.</p> : null}
    {jobs.filter(job => !job.output || job.status !== 'completed').map(job => <p key={job.id} role="status">
      {taskName(job.task)} · {job.profileLabel ?? publishedModelText(job) ?? jobModelText(job)}: {jobMessage(job, now)}{job.output ? '. The previous result is still shown.' : ''}
    </p>)}
    {jobs.length > 0 && <ResultDetails jobs={jobs} now={now} labelTasks />}
  </div>
}

function ResultPicker({ section, job, now, select }: {
  section: TaskSection; job: DisplayJob; now: number; select: (id: string) => void
}) {
  if (section.jobs.length < 2) return null
  return <label className="storage-field mb-2 pl-6">
    {taskName(section.task)} profile
    <Select variant="sm" width="full" value={job.id} onChange={event => select(event.target.value)}>
      {section.jobs.map(entry => <option key={entry.id} value={entry.id}>
        {publishedModelText(entry) ?? jobModelText(entry)} · {jobStatusText(entry, now)}
      </option>)}
    </Select>
  </label>
}

function TaskResultSection({ section, now, overlay }: {
  section: TaskSection; now: number; overlay: Overlay
}) {
  const { jobs } = section
  const { playable, setEnabled } = useTimedDetections()
  const [expanded, setExpanded] = useState<boolean>()
  const [selection, setSelection] = useState<string | null>(null)
  const job = selectedJob(jobs, selection)
  const open = expanded ?? opensByDefault(job)
  function toggle() {
    if (open && job?.resultId === overlay.active) overlay.select(null)
    if (!open && playable && job?.output && 'detections' in job.output) {
      setEnabled(true)
      overlay.select(job.resultId)
    }
    setExpanded(!open)
  }
  function select(id: string) {
    if (job?.resultId === overlay.active && overlay.active !== null) {
      overlay.select(playable ? jobs.find(entry => entry.id === id)?.resultId ?? null : null)
    }
    setSelection(id)
  }
  return <section className="border-t border-line">
    <ResultDisclosure task={section.task} count={jobs.length} job={job} now={now} open={open} toggle={toggle} />
    {open && (job ? <>
      <ResultPicker section={section} job={job} now={now} select={select} />
      <JobResult key={job.id} job={job} now={now} overlay={overlay} />
    </> : <p className="pb-3 pl-6 text-dim">No results yet.</p>)}
  </section>
}

function opensByDefault(job: DisplayJob | undefined) {
  return job?.status === 'completed' && (job.task === 'image.classification' || job.task === 'image.ocr')
}

function ResultDisclosure({ task, count, job, now, open, toggle }: {
  task: Task; count: number; job: DisplayJob | undefined; now: number; open: boolean; toggle: () => void
}) {
  const Icon = icons.get(task) ?? Scan
  const label = job ? jobStatusText(job, now) : 'Not started'
  return <button type="button" aria-expanded={open} className="flex w-full items-center gap-2 py-3 text-left" onClick={toggle}>
    <Icon size={16} className="shrink-0 text-accent"/><span className="grow font-semibold">{taskName(task)}</span>
    {count > 1 && <span className="text-xs text-dim">{count} profiles</span>}
    {job?.status === 'completed' ? <Check aria-label="Completed" size={15} className="text-accent"/> : <span className="text-xs text-dim">{label}</span>}
    <ChevronDown className={open ? 'shrink-0 rotate-180' : 'shrink-0'} size={15}/>
  </button>
}

export function FileImageTasks({ fileId, onBoxes }: ImageTaskProps) {
  return <FileResults key={fileId} fileId={fileId} onBoxes={onBoxes} />
}

function FileResults({ fileId, onBoxes }: ImageTaskProps) {
  const { active, setActive, rows, status, now, refresh, refreshing } = useFileImageTaskState(fileId)
  const { playable } = useTimedDetections()
  const overlay: Overlay = {
    active, onBoxes: playable ? undefined : onBoxes, select: setActive,
  }
  if (status === 'loading') return <FileTasksLoading />
  return <div className="text-[13px] [overflow-wrap:anywhere]">
    <div className="flex items-center justify-between py-2 text-xs text-dim">
      <span role="status">{status === 'failed' ? 'Could not load results.' : `${rows.flatMap(row => row.jobs).filter(job => job.resultId !== null).length} published results`}</span>
      <button type="button" className="p-2" title="Refresh results" aria-label="Refresh results" disabled={refreshing} onClick={refresh}><RefreshCw size={15}/></button>
    </div>
    {status === 'ready' && rows.map((section, index) => {
      if (section.task !== objectDetectionTask && section.task !== faceAnalysisTask)
        return <TaskResultSection key={section.task} section={section} now={now} overlay={overlay} />
      const firstDetection = rows.findIndex(row => row.task === objectDetectionTask || row.task === faceAnalysisTask)
      return index === firstDetection ? <MergedDetectionSection key="detections" rows={rows} now={now} overlay={overlay} onChange={refresh} refreshing={refreshing} /> : null
    })}
  </div>
}
