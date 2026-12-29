import { EmptyState } from '@/components/ui/empty-state'
import { PageHeader } from '@/components/drive/PageHeader'
import { lazy, Suspense, useState } from 'react'
import { PeopleRouteLoading } from './people/loading'
import { Navigate, useOutletContext } from 'react-router'
import { Button } from '@/components/ui/button'
import type { DriveLayoutContext } from '@/layouts/DriveLayout'

const PeoplePage = lazy(() => import('./people/page'))
export function PeopleRoute() {
  const { peopleAccess } = useOutletContext<DriveLayoutContext>()
  const [initialLoading, setInitialLoading] = useState(true)
  if (peopleAccess.state !== 'available' && !initialLoading) setInitialLoading(true)
  if (peopleAccess.state === 'hidden') return <Navigate to="/all-files" replace />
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
  return <>
    {initialLoading && <PeopleRouteLoading />}
    <Suspense fallback={null}>
      {peopleAccess.state === 'available' && <PeoplePage onInitialLoadingChange={setInitialLoading} />}
    </Suspense>
  </>
}
