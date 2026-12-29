import type { Face, Person, Run } from './api'

export type MainView = 'people' | 'review' | 'unassigned' | 'ignored'
export type FaceActionContext = 'person' | 'review' | 'unassigned' | 'ignored'
export type Notice = { text: string; error: boolean } | null
export type PersonProps = { person: Person; revision: number | null; run: Run; busy: boolean }
export type FaceProps = { faces: Face[]; person: Person | null; run: Run; busy: boolean }
export type PersonDialogProps = PersonProps & { onClose: () => void }
export type FaceDialogProps = FaceProps & {
  mode: FaceMode
  candidate: Person | null
  onClose: () => void
}
export type FaceMode = 'confirm' | 'reject' | 'skip' | 'move' | 'split' | 'create' | 'cover' | 'ignore' | 'restore' | 'resume'
