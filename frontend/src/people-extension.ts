import type { ComponentType } from 'react'

export type PeopleAccess =
  { state: 'hidden' | 'checking' | 'available' } | { state: 'error'; retry: () => void }

export const peopleRoute: { path: string; Component: ComponentType } | undefined = undefined
const hidden: PeopleAccess = { state: 'hidden' }

export function usePeopleAccess(_adminId: string | null | undefined): PeopleAccess {
  return hidden
}

export type FaceThumbnailLink = (options: { id: string }) => string | undefined

export const faceThumbnailPath: FaceThumbnailLink = () => undefined
