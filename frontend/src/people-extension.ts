import type { ComponentType } from 'react'

export type PeopleAccess =
  | { state: 'hidden' | 'checking' | 'available' }
  | { state: 'error'; retry: () => void }

/** Core builds have no People route or status probe. */
export const peopleRoute: { path: string; Component: ComponentType } | undefined = undefined
const hidden: PeopleAccess = { state: 'hidden' }

export function usePeopleAccess(_adminId: string | null | undefined): PeopleAccess {
  return hidden
}
