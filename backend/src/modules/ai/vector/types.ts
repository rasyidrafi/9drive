export type VectorTask = 'image.embedding' | 'face.analysis'
export type Space = { task: VectorTask; modelId: string; modelRevision: string; dimension: number; collection: string }
export type Source = { id: string; userId: string; fileId: string; task: string; modelId: string; modelRevision: string; result: unknown }
export type Payload = { ownerId: string; jobId: string; fileId: string; slot: number; fingerprint: string }
export type Point = { id: string; payload: Payload; vector: number[] }
export type Hit = Omit<Point, 'vector'> & { score: number }
export type Store = {
  healthy(): Promise<boolean>
  ensure(space: Space): Promise<void>
  replace(space: Space, jobId: string, points: Point[]): Promise<void>
  search(space: Space, ownerId: string, vector: number[], limit: number, offset: number): Promise<Hit[]>
  collections(): Promise<string[]>
  drop(collection: string): Promise<void>
}
export type VectorConfig = { spaces: Space[]; store: Store; intervalMs: number }
