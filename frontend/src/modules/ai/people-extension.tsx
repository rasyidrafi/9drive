import { EmptyState } from '@/components/ui/empty-state'
import { PageHeader } from '@/components/drive/PageHeader'
import { lazy, Suspense, useEffect, useState } from 'react'
import { PeopleLoading } from './people/loading'
import { Navigate, useOutletContext } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import type { DriveLayoutContext } from '@/layouts/DriveLayout'
import type { PeopleAccess } from '@/people-extension'
import { errorStatus, root } from './people/api'
import { apiFetch } from '@/lib/api'

export type { PeopleAccess } from '@/people-extension'

const PeoplePage = lazy(() => import('./people/page'))
const hidden: PeopleAccess = { state: 'hidden' }
const checking: PeopleAccess = { state: 'checking' }
const available: PeopleAccess = { state: 'available' }

export function usePeopleAccess(adminId: string | null | undefined): PeopleAccess {
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{ adminId: string; attempt: number; access: PeopleAccess }>()

  useEffect(() => {
    if (!adminId) return
    const controller = new AbortController()
    const commit = (access: PeopleAccess) => {
      if (!controller.signal.aborted) setResult({ adminId, attempt, access })
    }

    // The availability endpoint detects installation, not consent or index health.
    // Those states are handled by the People page once access is confirmed.
    void apiFetch(`${root}/availability`, { signal: controller.signal, cache: 'no-store' }).then(
      () => commit(available),
      (error: unknown) => {
        const status = errorStatus(error)
        if (status === 404 || status === 403 || status === 401) commit(hidden)
        else commit({ state: 'error', retry: () => setAttempt((value) => value + 1) })
      },
    )
    return () => controller.abort()
  }, [adminId, attempt])

  if (adminId === null) return hidden
  return result && result.adminId === adminId && result.attempt === attempt ? result.access : checking
}

function PeopleRoute() {
  const { peopleAccess } = useOutletContext<DriveLayoutContext>()
  if (peopleAccess.state === 'hidden') return <Navigate to="/all-files" replace />
  if (peopleAccess.state === 'checking') return <PeopleLoading />
  if (peopleAccess.state === 'error') {
    return (
      <div>
        <PageHeader title="People" />
        <EmptyState illustration="people" title="Could not check People availability"
          description="Check your connection and try again."
          action={<Button type="button" onClick={peopleAccess.retry}>Try again</Button>} />
      </div>
    )
  }
  return <Suspense fallback={<PeopleLoading />}><PeoplePage /></Suspense>
}

export const peopleRoute = { path: '/people', Component: PeopleRoute }
