export type Person = {
  id: string; name: string | null; hidden: boolean; coverId: string | null
  identityId?: string | null; provisional?: boolean; separated?: string[]
}
export type Face = {
  id: string; fileId: string; resultId: string; slot: number; space: string
  ignored?: boolean; sampleIndex?: number; core?: boolean; quality?: number; evidenceKey?: string; frames?: number[]; alternative?: string | null
  personId: string | null; confirmed: boolean; rejected: string[]; suggestion: string | null; skipped: boolean
}
export type Book = { people: Record<string, Person>; faces: Record<string, Face> }
export type Action =
  | { type: 'create'; ids: string[]; name?: string }
  | { type: 'confirm' | 'reject' | 'move'; ids: string[]; personId: string }
  | { type: 'skip' | 'split' | 'ignore' | 'restore' | 'unassign' | 'resume'; ids: string[] }
  | { type: 'rename'; personId: string; name: string }
  | { type: 'hide'; personId: string; hidden: boolean }
  | { type: 'cover'; personId: string; faceId: string | null }
  | { type: 'merge' | 'separate'; personId: string; sourceId: string }
  | { type: 'undo' }
