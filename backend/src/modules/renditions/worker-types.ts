import type { ConnectedAccount, File } from '@prisma/client'
import type { Job, Manifest, OutputNames } from './queue.js'
import type { RenderOptions } from './render-options.js'
import type { StageSourceOptions } from './source.js'

export type SourceFile = File & { connectedAccount: ConnectedAccount }
export type Rendered = OutputNames & { state: 'ready' | 'original' }
export type WorkerDependencies = {
  loadFile: (id: string) => Promise<SourceFile | null>
  stageSource: (file: SourceFile, options: StageSourceOptions) => Promise<void>
  directFromPrefix?: typeof import('./video.js')['directFromPrefix']
  renderImage: (input: string, options: RenderOptions) => Promise<Rendered>
  renderVideo: (input: string, options: RenderOptions) => Promise<Rendered>
  renderStoryboard?: (input: string, options: RenderOptions) => Promise<string | undefined>
  ownsLock?: () => Promise<boolean>
}
export type JobRun = {
  signal: AbortSignal
  guarded: <T>(work: Promise<T>) => Promise<T>
  isUnsettled: () => boolean
  dispose: () => Promise<void>
}
export type WorkerContext = {
  root: string
  deps: WorkerDependencies
  shutdown: AbortSignal
}
export type JobSetupOptions = WorkerContext & {
  dir: string
  job: Job
  holds: () => Promise<boolean>
  owns: () => Promise<boolean>
}
export type JobExecutionContext = JobSetupOptions & {
  scratch: string
  output: string
  input: string
  run: JobRun
}
export type RenderedJob = { source: SourceFile; rendered: Rendered; direct: boolean }
export type StagedJob = RenderedJob & { manifest: Manifest; bytes: number }
export type WorkerLock = {
  owns: () => Promise<boolean>
  heartbeat: () => Promise<boolean>
  release: () => Promise<void>
}
export type JobCandidate = { job: Job; foreground: boolean }
