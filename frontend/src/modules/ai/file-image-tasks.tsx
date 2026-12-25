import { useEffect, useState } from 'react'
import { Check, ChevronDown, Copy, RefreshCw, Tags, ScanText, ScanFace, Layers, Shapes, Captions } from 'lucide-react'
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
  'image.object_detection': Shapes, 'image.embedding': Layers, 'face.analysis': ScanFace }
const order = Object.keys(icons) as Task[]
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
  if ('objects' in output && !boxes.length) return <p>No objects detected.</p>
  return <>
    {'text' in output && <Ocr text={output.text} />}
    {'faceCount' in output && <p>{output.faceCount === 0 ? 'No faces detected' : `${output.faceCount} ${output.faceCount === 1 ? 'face' : 'faces'} detected`}</p>}
    {boxes.length > 0 && <><ul className="max-h-60 space-y-1 overflow-y-auto">{boxes.map((object, index) => <li key={index} className="flex items-center gap-2">
    {showing && <span className="min-w-5 rounded px-1 text-center text-xs font-semibold leading-5"
      style={{ background: boxColor(index), color: '#10241e' }}>{index + 1}</span>}
    <span>{object.label} · {percent(object.score)}</span>
  </li>)}</ul>
    {onBoxes && <button type="button" className="text-accent underline" aria-pressed={showing} onClick={toggle}>{showing ? 'Hide boxes' : 'Show on image'}</button>}</>}
  </>
}

export function FileImageTasks({ fileId, onBoxes }: ImageTaskProps) {
  const [active, setActive] = useState<Output | null>(null)
  const [expanded, setExpanded] = useState<Partial<Record<Task, boolean>>>({})
  const [rows, setRows] = useState<Row[]>([])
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
    void apiFetch<{ tasks: Row[] }>(`/system/ai/files/${encodeURIComponent(fileId)}/results`, { signal, cache: 'no-store' })
      .then(data => {
        if (signal.aborted) return
        setRows([...data.tasks].sort((a,b) => order.indexOf(a.task) - order.indexOf(b.task)))
        setStatus('ready')
      }).catch(() => { if (!signal.aborted) setStatus('failed') })
    return () => controller.abort()
  }, [fileId, revision])
  if (status === 'loading') return <LoadingRegion label="Loading AI results…">
    <div className="flex h-[47px] items-center justify-between pr-2">
      <Bone w="48%" h={12} /><Bone w={15} h={15} />
    </div>
    {order.map(task => <div key={task} className="flex h-11 items-center gap-2 border-t border-line">
      <Bone w={16} h={16} />
      <div className="grow"><Bone w={`${taskNames[task].length}ch`} h={13} /></div>
      <Bone w={15} h={15} /><Bone w={15} h={15} />
    </div>)}
  </LoadingRegion>
  return <div className="text-[13px] [overflow-wrap:anywhere]">
    <div className="flex items-center justify-between py-2 text-xs text-dim">
      <span role="status">{status === 'failed' ? 'Could not load results.' : `${rows.filter(r => r.status === 'completed').length} of ${rows.length} tasks completed`}</span>
      <button type="button" className="p-2" title="Refresh results" aria-label="Refresh results" onClick={() => refresh(r => r + 1)}><RefreshCw size={15}/></button>
    </div>
    {status === 'ready' && rows.map(({ task, status: state, jobs }) => {
      const Icon = icons[task]
      const open = expanded[task] ?? (state === 'completed' && (task === 'image.classification' || task === 'image.ocr'))
      return <section key={task} className="border-t border-line">
        <button type="button" aria-expanded={open} className="flex w-full items-center gap-2 py-3 text-left"
          onClick={() => {
            if (open && jobs.some(job => job.output === active)) setActive(null)
            setExpanded(previous => ({ ...previous, [task]: !open }))
          }}>
          <Icon size={16} className="shrink-0 text-accent"/><span className="grow font-semibold">{taskNames[task]}</span>
          {state === 'completed' ? <Check aria-label="Completed" size={15} className="text-accent"/> : <span className="text-xs text-dim">{jobs[0] ? jobStatusText(jobs[0], now) : jobStatusLabels[state]}</span>}
          <ChevronDown className={open ? 'shrink-0 rotate-180' : 'shrink-0'} size={15}/>
        </button>
        {open && !jobs.length && <p className="pb-3 pl-6 text-dim">No results yet.</p>}
        {open && jobs.map(job => <div key={job.id} className="space-y-2 pb-3 pl-6">
          {job.output ? <Result output={job.output} onBoxes={onBoxes} showing={active === job.output}
            toggle={() => setActive(active === job.output ? null : job.output)}/> : <p>{delayDescription(job, now) ?? (job.status === 'failed' ? workerErrorText(job.errorCode) : job.status === 'completed' ? 'Result unavailable.' : jobStatusText(job, now))}</p>}
          <details className="text-xs text-dim"><summary className="cursor-pointer">{jobModelText(job)} · {jobStatusText(job, now)}</summary>
            <p>Attempts: {job.attempt} · {formatDate(job.updatedAt)}{task === 'image.classification' && ` · Taxonomy v${job.taxonomyVersion}`}</p>
          </details>
        </div>)}
      </section>
    })}
  </div>
}
