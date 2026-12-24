import { useLayoutEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { AlertCircle, ArrowLeft } from 'lucide-react'
import { AuthFrame } from '@/components/auth/AuthFrame'
import { GoogleLogo } from '@/components/auth/GoogleLogo'
import { apiFetch } from '@/lib/api'
import { setAuthSession, type AuthUser } from '@/lib/auth'
import './google-callback.css'

type AuthResponse = { accessToken: string; refreshToken: string; user: AuthUser }

export function GoogleAuthPage() {
  const { key, search } = useLocation()
  const navigate = useNavigate()
  const [failedExchange, setFailedExchange] = useState<string>()
  const exchange = useRef<{ key: string; result: Promise<AuthResponse> } | null>(null)
  const params = new URLSearchParams(search)
  const token = params.get('token')
  const disabled = params.get('reason') === 'registration_disabled'
  const callbackError = disabled || params.get('status') === 'error' || !token

  useLayoutEffect(() => {
    // Consume the one-time handoff here; do not leave it in the address bar or Back history.
    if (token !== null && window.location.search === search) {
      const url = new URL(window.location.href)
      url.search = ''
      window.history.replaceState(window.history.state, '', url)
    }
    if (callbackError || !token) return

    // A Strict Mode effect replay must not consume the same one-time token twice.
    if (exchange.current?.key !== key) {
      exchange.current = {
        key,
        result: apiFetch<AuthResponse>('/auth/google/exchange', {
          method: 'POST',
          skipAuth: true,
          cache: 'no-store',
          referrerPolicy: 'no-referrer',
          body: JSON.stringify({ token }),
        }),
      }
    }

    let active = true
    exchange.current.result.then(({ accessToken, refreshToken, user }) => {
      if (!active) return
      setAuthSession(accessToken, refreshToken, user)
      navigate('/all-files', { replace: true })
    }).catch(() => {
      if (active) setFailedExchange(key)
    })
    return () => { active = false }
  }, [callbackError, key, navigate, search, token])

  const failed = callbackError || failedExchange === key

  return (
    <AuthFrame title="Google sign-in">
      <div className="google-callback">
        <div className="google-callback-icon" data-failed={failed}>
          {failed ? <AlertCircle size={21} aria-hidden="true" /> : <span aria-hidden="true"><GoogleLogo /></span>}
        </div>
        {failed ? (
          <>
            <div role="alert" className="google-callback-message">
              <h2>{disabled ? 'Registration is disabled' : 'Couldn’t complete sign-in'}</h2>
              <p>{disabled ? 'Ask your administrator to create an account for you.' : 'Return to sign-in and try again.'}</p>
            </div>
            <Link to="/login" replace className="google-callback-link"><ArrowLeft size={16} aria-hidden="true" />Back to sign-in</Link>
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
