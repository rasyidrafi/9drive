import { CircleAlert, RefreshCw, WifiOff } from 'lucide-react'
import { createContext, type ReactNode, useCallback, useContext, useEffect, useEffectEvent, useState, useSyncExternalStore } from 'react'
import { Button } from '@/components/ui/button'
import { checkApiConnection } from '@/lib/api'
import { apiConnectionFailed, subscribeApiConnection } from '@/lib/api-connectivity'
import './connection-notice.css'

type RetryNotice = {
  title: string
  message: string
  stale?: boolean
  retrying?: boolean
  onRetry: () => void
}

const ReadNoticeContext = createContext<((notice: RetryNotice) => () => void) | null>(null)
const STALE_NOTICE = 'Showing the last known values — changes are paused until a refresh succeeds.'

function subscribeOnline(onChange: () => void) {
  window.addEventListener('online', onChange)
  window.addEventListener('offline', onChange)
  return () => {
    window.removeEventListener('online', onChange)
    window.removeEventListener('offline', onChange)
  }
}

const isOnline = () => window.navigator.onLine !== false
const assumeOnline = () => true
const assumeConnected = () => false

function useOnlineStatus() {
  return useSyncExternalStore(subscribeOnline, isOnline, assumeOnline)
}

function ConnectionNotice({ title, message, stale, online, retrying, onRetry }: RetryNotice & { online: boolean }) {
  const Icon = online ? CircleAlert : WifiOff
  return <aside className="connection-notice" aria-label="Connection status">
    <Icon size={18} aria-hidden="true" className="text-danger" />
    <div role="alert" className="connection-notice-message text-sm">
      <p className="font-semibold">{online ? title : 'You’re offline'}</p>
      <p className="text-dim">{online ? message : 'Check your connection. We’ll retry when you’re back online.'}</p>
      {stale && <p className="mt-1 text-dim">{STALE_NOTICE}</p>}
    </div>
    <Button type="button" variant="outline" size="sm" disabled={!online} loading={retrying} onClick={onRetry}>
      <RefreshCw size={15} aria-hidden="true" />
      {online ? 'Retry' : 'Waiting for connection'}
    </Button>
  </aside>
}

export function RequestFailureNotice({ error, title, stale, retrying, onRetry }: Omit<RetryNotice, 'message'> & { error: string }) {
  const register = useContext(ReadNoticeContext)
  useEffect(() => {
    if (error !== '') return register?.({ title, message: error, stale, retrying, onRetry })
  }, [register, title, error, stale, retrying, onRetry])
  if (register !== null || error === '') return null
  return <StandaloneNotice title={title} message={error} stale={stale} retrying={retrying} onRetry={onRetry} />
}

function StandaloneNotice(props: RetryNotice) {
  return <ConnectionNotice {...props} online={useOnlineStatus()} />
}

export function ConnectionNoticeProvider({ children }: { children: ReactNode }) {
  const online = useOnlineStatus()
  const failed = useSyncExternalStore(subscribeApiConnection, apiConnectionFailed, assumeConnected)
  const [checking, setChecking] = useState(false)
  const [notices, setNotices] = useState<ReadonlyMap<symbol, RetryNotice>>(() => new Map())
  const register = useCallback((notice: RetryNotice) => {
    const key = Symbol()
    setNotices(previous => new Map(previous).set(key, notice))
    return () => setNotices(previous => {
      const next = new Map(previous)
      next.delete(key)
      return next
    })
  }, [])
  const readNotice = [...notices.values()].at(-1)

  async function recheck() {
    if (checking) return
    setChecking(true)
    try { await checkApiConnection() }
    finally { setChecking(false) }
  }

  const reconnect = useEffectEvent(() => {
    if (readNotice === undefined) void recheck()
    else if (readNotice.retrying !== true) readNotice.onRetry()
  })
  useEffect(() => {
    const onOnline = () => reconnect()
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [])

  return <ReadNoticeContext.Provider value={register}>
    {children}
    {readNotice !== undefined ? <ConnectionNotice {...readNotice} online={online} /> : (!online || failed) &&
      <ConnectionNotice online={online} title="Can’t reach 9Drive" message="Check your connection and try again." retrying={checking} onRetry={() => void recheck()} />}
  </ReadNoticeContext.Provider>
}
