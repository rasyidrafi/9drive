import { EmptyState } from '@/components/ui/empty-state'
import { PageHeader } from '@/components/drive/PageHeader'
import { lazy, Suspense } from 'react'
import { PeopleLoading } from './people/loading'
import { Navigate, useOutletContext } from 'react-router'
import { Button } from '@/components/ui/button'
import type { DriveLayoutContext } from '@/layouts/DriveLayout'

const PeoplePage = lazy(() => import('./people/page'))
export function PeopleRoute() {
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
