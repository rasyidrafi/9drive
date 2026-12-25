import { Navigate, Outlet } from 'react-router-dom'
import { useSyncExternalStore } from 'react'
import { getAccessToken, onSessionChange } from '@/lib/auth'

const signedIn = () => !!getAccessToken()

export function ProtectedRoute() {
  // Remove mounted private images as soon as a failed refresh ends the session.
  return useSyncExternalStore(onSessionChange, signedIn, signedIn) ? <Outlet /> : <Navigate to="/login" replace />
}
