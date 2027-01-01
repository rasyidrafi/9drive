import { useEffect, useState } from 'react'
import type { FaceThumbnailLink, PeopleAccess } from '@/people-extension'
import { PeopleRoute } from './people-extension'
import { isPeopleUnavailable, peopleApi } from './people/api'
import { faceThumbnailPath as buildFaceThumbnailPath } from './people/people-paths'

export const faceThumbnailPath: FaceThumbnailLink = buildFaceThumbnailPath
export type { PeopleAccess } from '@/people-extension'

export const peopleRoute = { path: '/people', Component: PeopleRoute }

const hidden: PeopleAccess = { state: 'hidden' }
const checking: PeopleAccess = { state: 'checking' }
const available: PeopleAccess = { state: 'available' }

export function usePeopleAccess(adminId: string | null | undefined): PeopleAccess {
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{ adminId: string; attempt: number; access: PeopleAccess }>()

  useEffect(() => {
    if (adminId == null || adminId === '') return
    const controller = new AbortController()
    const commit = (access: PeopleAccess) => {
      if (!controller.signal.aborted) setResult({ adminId, attempt, access })
    }

    void peopleApi.getAvailability({ signal: controller.signal }).then(
      () => commit(available),
      (error: unknown) => {
        if (isPeopleUnavailable(error)) commit(hidden)
        else commit({ state: 'error', retry: () => setAttempt((value) => value + 1) })
      },
    )
    return () => controller.abort()
  }, [adminId, attempt])

  if (adminId === null) return hidden
  return result && result.adminId === adminId && result.attempt === attempt
    ? result.access
    : checking
}
