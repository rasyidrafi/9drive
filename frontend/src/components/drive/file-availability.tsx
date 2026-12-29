import { useEffect, useState, useSyncExternalStore } from 'react'
import { FileQuestion } from 'lucide-react'
import { apiFetch } from '@/lib/api'
import { getSessionId, isSessionStorageChange, onSessionChange } from '@/lib/auth'
import { ResourceState } from './ResourceUI'

type Status = 'loading' | 'available' | 'missing' | 'error'
type Flight = { controller: AbortController; users: number; promise: Promise<Status> }
const flights = new Map<string, Flight>()

function acquire(id: string, session: string | null) {
  const key = JSON.stringify([session, id])
  let flight = flights.get(key)
  if (!flight) {
    const controller = new AbortController()
    const promise: Promise<Status> = apiFetch<{ available: boolean }>(`/files/${encodeURIComponent(id)}/availability`, { signal: controller.signal, cache: 'no-store' })
      .then(result => typeof result.available === 'boolean' ? (result.available ? 'available' : 'missing') : 'error')
      .catch((error: unknown) => error !== null && typeof error === 'object' && 'code' in error && error.code === 'FILE_NOT_FOUND' ? 'missing' : 'error')
    flight = { controller, users: 0, promise }
    flights.set(key, flight)
    const current = flight
    void promise.finally(() => { if (flights.get(key) === current) flights.delete(key) })
  }
  flight.users++
  const current = flight
  return { promise: current.promise, release: () => {
    current.users--
    if (current.users === 0 && flights.get(key) === current) {
      flights.delete(key)
      current.controller.abort()
    }
  } }
}

function subscribeSession(change: () => void) {
  const unsubscribe = onSessionChange(change)
  const storage = (event: StorageEvent) => { if (isSessionStorageChange(event.key)) change() }
  window.addEventListener('storage', storage)
  return () => { unsubscribe(); window.removeEventListener('storage', storage) }
}

export function useFileAvailability(id: string | undefined) {
  const session = useSyncExternalStore(subscribeSession, getSessionId, () => null)
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{ id: string; session: string | null; attempt: number; status: Status }>()
  const [previous, setPrevious] = useState({ id, session, generation: 0 })
  if (previous.id !== id || previous.session !== session) {
    setPrevious({ id, session, generation: previous.generation + Number(previous.session !== session) })
    setResult(undefined)
  }
  useEffect(() => {
    if (id === undefined || id === '') return
    let active = true
    const request = acquire(id, session)
    void request.promise.then(status => { if (active) setResult({ id, session, attempt, status }) })
    return () => { active = false; request.release() }
  }, [id, session, attempt])
  const status: Status = id === undefined || id === '' ? 'missing' : result !== undefined && result.id === id && result.session === session && result.attempt === attempt ? result.status : 'loading'
  // WHY: Key parallel requests to retries and session changes without exposing session IDs.
  return { status, generation: previous.generation + attempt, retry: () => setAttempt(value => value + 1) }
}

export function FileAvailabilityState({ status, retry }: { status: Status; retry: () => void }) {
  if (status === 'loading') return <ResourceState icon={FileQuestion} title="Checking file…" pending />
  return <ResourceState icon={FileQuestion} title={status === 'missing' ? 'File unavailable' : 'Couldn’t check file'}
    description={status === 'missing' ? 'This file may have been moved to trash or may no longer be accessible.' : 'There was a problem checking this file. Please try again.'}
    error={status === 'error'} onRetry={retry} />
}
