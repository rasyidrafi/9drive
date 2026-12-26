import { useEffect, useRef, useSyncExternalStore } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { AlertCircle, ArrowLeft, CircleCheck } from 'lucide-react'
import { AuthFrame } from '@/components/auth/AuthFrame'
import { Button } from '@/components/ui/button'
import './google-callback.css'

const redirectDelayMs = 1600
const subscribeToOpener = () => () => undefined
const getOpener = () => window.opener as Window | null
const getServerOpener = () => null

export function GoogleConnectedPage() {
  const { key, search } = useLocation()
  const navigate = useNavigate()
  const status = new URLSearchParams(search).get('status') === 'success' ? 'success' : 'error'
  const ok = status === 'success'
  const opener = useSyncExternalStore(subscribeToOpener, getOpener, getServerOpener)
  const isPopup = opener !== null && !opener.closed
  const posted = useRef<string | undefined>(undefined)

  useEffect(() => {
    if (isPopup && posted.current !== key) {
      posted.current = key
      opener.postMessage({ type: 'GOOGLE_CONNECTED', status }, window.location.origin)
    }

    if (!ok) return
    const timer = window.setTimeout(() => {
      if (isPopup) window.close()
      else void navigate('/settings', { replace: true })
    }, redirectDelayMs)
    return () => window.clearTimeout(timer)
  }, [isPopup, key, navigate, ok, opener, status])

  return (
    <AuthFrame title="Google Drive connection">
      <div className="google-callback">
        <div className="google-callback-icon" data-failed={!ok}>
          {ok ? <CircleCheck size={21} aria-hidden="true" /> : <AlertCircle size={21} aria-hidden="true" />}
        </div>
        <div className="google-callback-message" role={ok ? 'status' : 'alert'}>
          <h2>{ok ? 'Google Drive connected' : 'Couldn’t connect Google Drive'}</h2>
          <p>{ok
            ? isPopup ? 'This window will close automatically.' : 'Returning to settings…'
            : isPopup ? 'Close this window and try connecting your account again.' : 'Return to settings to try connecting your account again.'}</p>
        </div>
        {isPopup ? (
          <Button variant="outline" type="button" className="justify-self-start" onClick={() => {
            window.close()
            if (!window.closed) void navigate('/settings', { replace: true })
          }}>Close window</Button>
        ) : (
          <Link to="/settings" replace className="google-callback-link"><ArrowLeft size={16} aria-hidden="true" />Back to settings</Link>
        )}
      </div>
    </AuthFrame>
  )
}
