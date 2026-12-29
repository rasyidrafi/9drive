export type RemoteTask = 'image.rendition' | 'video.rendition' | 'video.frame'

export type RemoteRouteMode = 'external-only' | 'specific'

export type RemoteRoute = { mode: RemoteRouteMode; workerId?: string }

export type RemoteRouteResolver = (options: {
  userId: string
  task: RemoteTask
}) => Promise<RemoteRoute>

export type RemoteDispatchOptions = {
  userId: string
  task: RemoteTask
  signal: AbortSignal
  sourceRef: import('../workers/processing-source.js').SourceRef
  outputDir: string
  params: Record<string, unknown>
  priority?: number
  check?: () => Promise<boolean>
}

export type RemoteDispatchResult = Record<string, unknown>

export type RemoteDispatcher = (options: RemoteDispatchOptions) => Promise<RemoteDispatchResult>
