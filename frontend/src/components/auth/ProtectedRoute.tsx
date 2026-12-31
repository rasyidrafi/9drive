import { useEffect, useState, useSyncExternalStore } from 'react'
import { Navigate, Outlet } from 'react-router'
import { PageLoading } from '@/components/ui/page-loading'
import { RequestFailureNotice } from '@/components/ui/connection-notice'
import { restoreBrowserSession } from '@/lib/api'
import { getAccessToken, getSessionId, onSessionChange } from '@/lib/auth'

const hasAccessToken = () => (getAccessToken() ?? '') !== ''

function RestoreSession({ sessionId }: { sessionId: string }) {
  const [attempt, setAttempt] = useState(0)
  const [failedAttempt, setFailedAttempt] = useState<number | null>(null)
  useEffect(() => {
    let active = true
    void restoreBrowserSession(sessionId).catch(() => {
      if (active) setFailedAttempt(attempt)
    })
    return () => { active = false }
  }, [sessionId, attempt])

  if (failedAttempt === null) return <PageLoading label="Restoring session" />
  return <RequestFailureNotice title="Couldn’t restore your session" error="Try again to reconnect to your account."
    retrying={failedAttempt !== attempt} onRetry={() => setAttempt(value => value + 1)} />
}

export function ProtectedRoute() {
  const sessionId = useSyncExternalStore(onSessionChange, getSessionId, getSessionId)
  const signedIn = useSyncExternalStore(onSessionChange, hasAccessToken, hasAccessToken)
  if (sessionId === null || sessionId === '') return <Navigate to="/login" replace />
  if (!signedIn) return <RestoreSession key={sessionId} sessionId={sessionId} />
  return <Outlet />
}
