import { AlertCircle, ArrowLeft } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { AuthFrame } from '@/components/auth/AuthFrame'
import { GoogleLogo } from '@/components/auth/GoogleLogo'
import { apiFetch, browserSessionRequest } from '@/lib/api'
import { type AuthSession, setAuthSession } from '@/lib/auth'
import './google-callback.css'

function useGoogleHandoff() {
  const { key, search } = useLocation()
  const navigate = useNavigate()
  const [failedExchange, setFailedExchange] = useState<string>()
  const exchange = useRef<{ key: string; result: Promise<AuthSession> } | null>(null)
  const params = new URLSearchParams(search)
  const token = params.get('token') ?? ''
  const disabled = params.get('reason') === 'registration_disabled'
  const callbackError = disabled || params.get('status') === 'error' || !token

  useLayoutEffect(() => {
    // WHY: Remove the one-time credential before it can remain in the address bar or Back history.
    if (new URLSearchParams(search).has('token') && window.location.search === search) {
      const url = new URL(window.location.href)
      url.search = ''
      window.history.replaceState(window.history.state, '', url)
    }
    if (callbackError) return

    // WHY: Reuse the exchange on Strict Mode replay; the server accepts the handoff only once.
    if (exchange.current?.key !== key) {
      exchange.current = {
        key,
        result: apiFetch<AuthSession>('/auth/google/exchange', {
          ...browserSessionRequest,
          skipAuth: true,
          body: JSON.stringify({ token }),
        }),
      }
    }

    let active = true
    exchange.current.result
      .then((session) => {
        if (!active) return
        setAuthSession(session)
        return navigate('/all-files', { replace: true })
      })
      .catch(() => {
        if (active) setFailedExchange(key)
      })
    return () => {
      active = false
    }
  }, [callbackError, key, navigate, search, token])

  return { disabled, failed: callbackError || failedExchange === key }
}

export function GoogleAuthPage() {
  const { disabled, failed } = useGoogleHandoff()

  return (
    <AuthFrame title="Google sign-in">
      <div className="google-callback">
        <div className="google-callback-icon" data-failed={failed}>
          {failed ? (
            <AlertCircle size={21} aria-hidden="true" />
          ) : (
            <span aria-hidden="true">
              <GoogleLogo />
            </span>
          )}
        </div>
        {failed ? (
          <>
            <div role="alert" className="google-callback-message">
              <h2>{disabled ? 'Registration is disabled' : 'Couldn’t complete sign-in'}</h2>
              <p>
                {disabled
                  ? 'Ask your administrator to create an account for you.'
                  : 'Return to sign-in and try again.'}
              </p>
            </div>
            <Link to="/login" replace className="google-callback-link">
              <ArrowLeft size={16} aria-hidden="true" />
              Back to sign-in
            </Link>
          </>
        ) : (
          <div role="status" className="google-callback-message">
            <h2>Completing sign-in…</h2>
            <p>Keep this page open while 9Drive finishes signing you in.</p>
          </div>
        )}
      </div>
    </AuthFrame>
  )
}
