export type VectorTask = 'image.embedding' | 'face.analysis'
export type Space = {
  profileId: string
  task: VectorTask
  modelId: string
  modelRevision: string
  dimension: number
  collection: string
}
export type Source = {
  id: string
  profileId: string
  userId: string
  fileId: string
  task: string
  modelId: string
  modelRevision: string
  completedAt: Date
  result: unknown
  frameDigests?: unknown
}
export type Payload = {
  ownerId: string
  profileId: string
  resultId: string
  fileId: string
  slot: number
  fingerprint: string
}
export type Point = { id: string; payload: Payload; vector: number[] }
export type Hit = Omit<Point, 'vector'> & { score: number }
export type IgnoredPointScope = {
  userId: string
  space: Space
  points?: readonly { resultId: string; slot: number }[]
}
export type IgnoredPointReader = (scope: IgnoredPointScope, limit: number) => Promise<string[]>
export type IndexAddress = Pick<Payload, 'ownerId' | 'profileId' | 'resultId'> & { collection: string }
export type ReplaceOptions = Omit<IndexAddress, 'collection'> & { space: Space; points: Point[] }
export type SearchOptions = {
  space: Space
  ownerId: string
  vector: number[]
  limit: number
  offset: number
  scoreThreshold?: number
  excludedPointIds?: string[]
  readIgnoredPointIds?: IgnoredPointReader
}
export const MAX_EXCLUDED_POINT_IDS = 256
export type Store = {
  healthy(): Promise<boolean>
  inspect(space: Space): Promise<{ state: 'missing' | 'ready' | 'offline'; points: number | null }>
  ensure(space: Space): Promise<void>
  replace(options: ReplaceOptions): Promise<void>
  remove(address: IndexAddress): Promise<void>
  search(options: SearchOptions): Promise<Hit[]>
  contains(options: { space: Space; point: Point }): Promise<boolean>
  count(options: { space: Space; ownerId: string }): Promise<number>
}
export type VectorConfig = { spaces: Space[]; store: Store; intervalMs: number }
export type VectorIndexingMode = 'embedded' | 'dedicated'
export type VectorSettings = VectorConfig & { indexingMode: VectorIndexingMode }
