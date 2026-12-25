import { useEffect, useMemo, useState } from 'react'
import { Check, ChevronDown, Copy, RefreshCw, Tags, ScanText, Scan, Layers, Eye, EyeOff, Captions } from 'lucide-react'
import { apiFetch, formatDate } from '@/lib/api'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { getStoredUser } from '@/lib/auth'
import { boxColor, type ImageTaskProps, type DetailBox } from '@/lib/detail-box'
import { jobStatusLabels, jobStatusText, delayDescription, jobModelText, taskNames, workerErrorText, type ClassificationLabel, type ImageJob, type FileTaskStatus, type Task } from './machine-learning'

export function isImageFile(file: { mimeType?: string | null; kind?: string | null } | null | undefined): boolean {
  if (getStoredUser()?.role !== 'admin') return false
  const mime = file?.mimeType?.toLowerCase() ?? ''
  if (mime.startsWith('image/')) return true
  return file?.kind === 'image'
}

type Detection = Pick<DetailBox, 'box' | 'score'>
type Output = { labels: ClassificationLabel[] } | { caption: string } | { text: string; lines?: (Detection & { text: string })[] } |
  { objects: DetailBox[] } | { faceCount: number; faces?: Detection[] } | { dimensions: number }
type DisplayJob = Omit<ImageJob, 'result'> & { output: Output | null }
type Row = { task: Task; status: FileTaskStatus; jobs: DisplayJob[] }
const icons = { 'image.classification': Tags, 'image.ocr': ScanText, 'image.caption': Captions,
  'image.object_detection': Scan, 'image.embedding': Layers, 'face.analysis': Scan }
const order = Object.keys(icons) as Task[]
const detectionTask = 'image.object_detection'
const sectionOrder = order.filter(task => task !== 'face.analysis')
const sectionName = (task: Task) => task === detectionTask ? 'Face & object detection' : taskNames[task]
const matchScore = (score: number) => Number(score.toPrecision(3)).toString()
const percent = (score: number) => score.toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 1 })

function Ocr({ text }: { text: string }) {
  const [feedback, setFeedback] = useState('')
  async function copy() {
    try { await navigator.clipboard.writeText(text); setFeedback('Copied') }
    catch { setFeedback('Select the text to copy it manually.') }
  }
  if (!text) return <p>No text detected.</p>
  return <div className="rounded-lg bg-inset p-3">
    <button className="float-right ml-2 p-1" type="button" aria-label="Copy recognized text" title="Copy text" onClick={copy}><Copy size={16} /></button>
    <p dir="auto" className="whitespace-pre-wrap select-text">{text}</p>
    {feedback && <p className="mt-1 text-xs text-dim" role="status">{feedback}</p>}
  </div>
}

function displayBoxes(output: Output): DetailBox[] {
  if ('objects' in output) return output.objects
  if ('faceCount' in output) return output.faces?.map(({ box, score }) => ({ box, score, label: 'Face' })) ?? []
  if ('text' in output) return output.lines?.map(({ box, score, text }) => ({ box, score, label: text })) ?? []
  return []
}

// Preserve the original jobs for progress and diagnostics. Only their display
// boxes are combined, in the same order as the numbered image overlay.
function groupDetections(rows: Row[]) {
  const jobs = rows.filter(row => row.task === detectionTask || row.task === 'face.analysis').flatMap(row => row.jobs)
  const objects = jobs.flatMap(job => job.output ? displayBoxes(job.output) : [])
  const missingBoxes = jobs.reduce((sum, { output }) => output && 'faceCount' in output
    ? sum + Math.max(0, output.faceCount - (output.faces?.length ?? 0)) : sum, 0)
  const pending = jobs.find(job => job.status === 'failed') ?? jobs.find(job => job.status !== 'completed')
  return { jobs, output: { objects }, missingBoxes, pending }
}

function jobMessage(job: DisplayJob, now: number) {
  return delayDescription(job, now) ?? (job.status === 'failed' ? workerErrorText(job.errorCode)
    : job.status === 'completed' ? 'Result unavailable.' : jobStatusText(job, now))
}

function Result({ output, onBoxes, showing, toggle }: {
  output: Output; onBoxes?: ImageTaskProps['onBoxes']; showing: boolean; toggle: () => void
}) {
  useEffect(() => {
    if (!showing || !onBoxes) return
    onBoxes(displayBoxes(output))
    return () => onBoxes([])
  }, [showing, output, onBoxes])
  if ('caption' in output) return <p dir="auto" className="select-text">{output.caption}</p>
  if ('dimensions' in output) return <p>{output.dimensions} dimensions · Image embedding generated</p>
  if ('labels' in output) return <><p className="text-xs text-dim">Raw match scores, not detection confidence.</p><ul className="flex flex-wrap gap-1.5">
    {output.labels.map(root => <li key={root.label} className="rounded-md bg-selected px-2 py-1 text-accent">
      <span className="font-medium">{root.label}</span> {matchScore(root.score)}
      {root.children?.map(child => <div key={child.label} className="text-xs">› {child.label} {matchScore(child.score)}</div>)}
    </li>)}
  </ul></>
  const boxes = displayBoxes(output)
  const ToggleIcon = showing ? EyeOff : Eye
  return <>
    {'text' in output && <Ocr text={output.text} />}
    {boxes.length > 0 && <><ul className="max-h-60 space-y-1 overflow-y-auto">{boxes.map((object, index) => <li key={index} className="flex items-center gap-2">
    {showing && <span className="min-w-5 rounded px-1 text-center text-xs font-semibold leading-5"
      style={{ background: boxColor(index), color: '#10241e' }}>{index + 1}</span>}
    <span>{object.label}</span><span className="ml-auto text-dim tabular-nums">{percent(object.score)}</span>
  </li>)}</ul>
    {onBoxes && <button type="button" className="flex items-center gap-1.5 text-accent underline underline-offset-2" aria-pressed={showing} onClick={toggle}><ToggleIcon size={15}/>{showing ? 'Hide boxes' : 'Show on image'}</button>}</>}
  </>
}

export function FileImageTasks({ fileId, onBoxes: showBoxes }: ImageTaskProps) {
  const [multiFrame, setMultiFrame] = useState(false)
  // Detections from different moments cannot share the static poster overlay.
  const onBoxes = multiFrame ? undefined : showBoxes
  const [active, setActive] = useState<Output | null>(null)
  const [expanded, setExpanded] = useState<Partial<Record<Task, boolean>>>({})
  const [rows, setRows] = useState<Row[]>([])
  const detections = useMemo(() => groupDetections(rows), [rows])
  const [revision, refresh] = useState(0)
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!rows.some(row => row.jobs.some(job => job.delay))) return
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [rows])
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setActive(null)
    setStatus('loading')
    void apiFetch<{ tasks: Row[]; multiFrame: boolean }>(`/system/ai/files/${encodeURIComponent(fileId)}/results`, { signal, cache: 'no-store' })
      .then(data => {
        if (signal.aborted) return
        setMultiFrame(data.multiFrame)
        setRows([...data.tasks].sort((a,b) => order.indexOf(a.task) - order.indexOf(b.task)))
        setStatus('ready')
      }).catch(() => { if (!signal.aborted) setStatus('failed') })
    return () => controller.abort()
  }, [fileId, revision])
  if (status === 'loading') return <LoadingRegion label="Loading AI results…">
    <div className="flex h-[47px] items-center justify-between pr-2">
      <Bone w="48%" h={12} /><Bone w={15} h={15} />
    </div>
    {sectionOrder.map(task => <div key={task} className="flex h-11 items-center gap-2 border-t border-line">
      <Bone w={16} h={16} />
      <div className="grow"><Bone w={`${sectionName(task).length}ch`} h={13} /></div>
      <Bone w={15} h={15} /><Bone w={15} h={15} />
    </div>)}
  </LoadingRegion>
  return <div className="text-[13px] [overflow-wrap:anywhere]">
    <div className="flex items-center justify-between py-2 text-xs text-dim">
      <span role="status">{status === 'failed' ? 'Could not load results.' : `${rows.filter(r => r.status === 'completed').length} of ${rows.length} tasks completed`}</span>
      <button type="button" className="p-2" title="Refresh results" aria-label="Refresh results" onClick={() => refresh(r => r + 1)}><RefreshCw size={15}/></button>
    </div>
    {status === 'ready' && multiFrame && <p className="pb-2 text-xs text-dim">Results combine sampled frames. Boxes are hidden because positions change during playback.</p>}
    {status === 'ready' && sectionOrder.map(task => {
      const merged = task === detectionTask
      const row = rows.find(r => r.task === task) ?? (merged ? rows.find(r => r.task === 'face.analysis') : undefined)
      if (!row) return null
      const jobs = merged ? detections.jobs : row.jobs
      const statusJob = merged ? detections.pending : jobs[0]
      const state = merged && jobs.length ? statusJob?.status ?? 'completed' : row.status
      const Icon = icons[task]
      const open = expanded[task] ?? (state === 'completed' && (task === 'image.classification' || task === 'image.ocr'))
      return <section key={task} className="border-t border-line">
        <button type="button" aria-expanded={open} className="flex w-full items-center gap-2 py-3 text-left"
          onClick={() => {
            if (open && (merged ? active === detections.output : jobs.some(job => job.output === active))) setActive(null)
            setExpanded(previous => ({ ...previous, [task]: !open }))
          }}>
          <Icon size={16} className="shrink-0 text-accent"/><span className="grow font-semibold">{sectionName(task)}</span>
          {state === 'completed' ? <Check aria-label="Completed" size={15} className="text-accent"/> : <span className="text-xs text-dim">{statusJob ? jobStatusText(statusJob, now) : jobStatusLabels[state]}</span>}
          <ChevronDown className={open ? 'shrink-0 rotate-180' : 'shrink-0'} size={15}/>
        </button>
        {open && !jobs.length && <p className="pb-3 pl-6 text-dim">No results yet.</p>}
        {open && merged && jobs.length > 0 && <div className="space-y-2 pb-3 pl-6">
          <Result output={detections.output} onBoxes={onBoxes} showing={active === detections.output}
            toggle={() => setActive(active === detections.output ? null : detections.output)}/>
          {detections.missingBoxes > 0 && <p>Faces without boxes: {detections.missingBoxes}</p>}
          {!detections.output.objects.length && !detections.missingBoxes && jobs.every(job => job.output) &&
            <p>No faces or objects detected.</p>}
          {jobs.filter(job => !job.output).map(job => <p key={job.id}>{taskNames[job.task]}: {jobMessage(job, now)}</p>)}
          <details className="text-xs text-dim"><summary className="cursor-pointer">Model details</summary>
            {jobs.map(job => <div key={job.id} className="mt-2">
              <p>{job.task === 'face.analysis' ? 'Faces' : 'Objects'} · {jobModelText(job)} · {jobStatusText(job, now)}</p>
              <p>Attempts: {job.attempt} · {formatDate(job.updatedAt)}</p>
            </div>)}
          </details>
        </div>}
        {open && !merged && jobs.map(job => <div key={job.id} className="space-y-2 pb-3 pl-6">
          {job.output ? <Result output={job.output} onBoxes={onBoxes} showing={active === job.output}
            toggle={() => setActive(active === job.output ? null : job.output)}/> : <p>{jobMessage(job, now)}</p>}
          <details className="text-xs text-dim"><summary className="cursor-pointer">{jobModelText(job)} · {jobStatusText(job, now)}</summary>
            <p>Attempts: {job.attempt} · {formatDate(job.updatedAt)}{task === 'image.classification' && ` · Taxonomy v${job.taxonomyVersion}`}</p>
          </details>
        </div>)}
      </section>
    })}
  </div>
}
