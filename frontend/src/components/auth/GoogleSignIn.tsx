import { useEffect, useRef, useState } from 'react'
import { GoogleLogo } from '@/components/auth/GoogleLogo'
import { Button } from '@/components/ui/button'
import { apiFetch } from '@/lib/api'

type GoogleSignInProps = {
  disabled?: boolean
  registration?: boolean
  setError: (message: string) => void
}

function useGoogleRedirect({
  registration,
  setError,
}: Pick<GoogleSignInProps, 'registration' | 'setError'>) {
  const [phase, setPhase] = useState<'idle' | 'requesting' | 'redirecting'>('idle')
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  async function continueWithGoogle() {
    if (pending.current !== null) return
    const controller = new AbortController()
    pending.current = controller
    setPhase('requesting')
    setError('')
    try {
      const data = await apiFetch<{ url: string }>('/auth/google/url', {
        skipAuth: true,
        signal: controller.signal,
      })
      if (controller.signal.aborted) return
      window.location.href = data.url
      // WHY: Keep sign-in disabled until the browser leaves to avoid a second OAuth handoff.
      setPhase('redirecting')
    } catch (err) {
      if (controller.signal.aborted) return
      const fallback = registration ? 'Google register failed' : 'Google login failed'
      setError(err instanceof Error ? err.message : fallback)
      pending.current = null
      setPhase('idle')
    }
  }

  return { phase, continueWithGoogle }
}

export function GoogleSignIn({
  disabled = false,
  registration = false,
  setError,
}: GoogleSignInProps) {
  const { phase, continueWithGoogle } = useGoogleRedirect({ registration, setError })
  const label = registration ? 'Continue with Google and connect Drive' : 'Continue with Google'

  return (
    <div className="mt-4 grid gap-3">
      <div className="flex items-center gap-3 text-xs font-semibold uppercase tracking-wide text-slate-400">
        <span className="h-px flex-1 bg-slate-200" />
        or
        <span className="h-px flex-1 bg-slate-200" />
      </div>
      <Button
        variant="outline"
        disabled={phase !== 'idle' || disabled}
        onClick={() => void continueWithGoogle()}
      >
        <GoogleLogo />
        {phase === 'requesting'
          ? 'Connecting...'
          : phase === 'redirecting'
            ? 'Redirecting...'
            : label}
      </Button>
    </div>
  )
}
