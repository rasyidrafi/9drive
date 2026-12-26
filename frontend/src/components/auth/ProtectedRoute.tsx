import { useEffect, useState, useSyncExternalStore } from 'react'
import { Navigate, Outlet } from 'react-router'
import { Button } from '@/components/ui/button'
import { restoreBrowserSession } from '@/lib/api'
import { getAccessToken, getSessionId, onSessionChange } from '@/lib/auth'

const hasAccessToken = () => (getAccessToken() ?? '') !== ''

function RestoreSession({ sessionId }: { sessionId: string }) {
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    void restoreBrowserSession(sessionId).catch(() => {
      if (active) setFailed(true)
    })
    return () => { active = false }
  }, [sessionId])

  if (!failed) return <p role="status">Restoring session…</p>
  return (
    <div role="alert">
      Could not restore your session.{' '}
      <Button onClick={() => window.location.reload()}>Retry</Button>
    </div>
  )
}

export function ProtectedRoute() {
  const sessionId = useSyncExternalStore(onSessionChange, getSessionId, getSessionId)
  const signedIn = useSyncExternalStore(onSessionChange, hasAccessToken, hasAccessToken)
  if (sessionId === null || sessionId === '') return <Navigate to="/login" replace />
  if (!signedIn) return <RestoreSession key={sessionId} sessionId={sessionId} />
  return <Outlet />
}
