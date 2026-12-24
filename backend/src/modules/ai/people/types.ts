export type Person = { id: string; name: string | null; hidden: boolean; coverId: string | null }
export type Face = {
  id: string; fileId: string; jobId: string; slot: number; space: string; pending?: boolean
  personId: string | null; confirmed: boolean; rejected: string[]; suggestion: string | null; skipped: boolean
}
export type Book = { people: Record<string, Person>; faces: Record<string, Face> }
export type Action =
  | { type: 'create'; ids: string[]; name?: string }
  | { type: 'confirm' | 'reject' | 'move'; ids: string[]; personId: string }
  | { type: 'skip' | 'split'; ids: string[] }
  | { type: 'rename'; personId: string; name: string }
  | { type: 'hide'; personId: string; hidden: boolean }
  | { type: 'cover'; personId: string; faceId: string | null }
  | { type: 'merge'; personId: string; sourceId: string }
  | { type: 'undo' }
export type Calibration = { accept: number; review: number; margin: number }
