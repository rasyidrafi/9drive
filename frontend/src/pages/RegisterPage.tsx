import { type FormEvent, useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { AuthFrame } from '@/components/auth/AuthFrame'
import { CredentialField } from '@/components/auth/CredentialField'
import { GoogleSignIn } from '@/components/auth/GoogleSignIn'
import {
  isRegistrationCaptchaRequired,
  useRegistrationCaptcha,
} from '@/components/auth/registration-captcha'
import { Button } from '@/components/ui/button'
import { apiFetch, browserSessionRequest } from '@/lib/api'
import { type AuthSession, setAuthSession } from '@/lib/auth'

function useRegistrationAvailability() {
  const [registrationOpen, setRegistrationOpen] = useState(true)
  useEffect(() => {
    apiFetch<{ open: boolean }>('/auth/registration', { skipAuth: true })
      .then((data) => setRegistrationOpen(data.open))
      .catch(() => undefined)
  }, [])
  return registrationOpen
}

function useRegistrationForm(setError: (message: string) => void) {
  const navigate = useNavigate()
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const captcha = useRegistrationCaptcha()

  async function submit(event: FormEvent) {
    event.preventDefault()
    setLoading(true)
    setError('')
    const token = captcha.token.current
    if (isRegistrationCaptchaRequired && !token) {
      setError('Please complete the captcha.')
      setLoading(false)
      return
    }
    try {
      const data = await apiFetch<AuthSession>('/auth/register', {
        ...browserSessionRequest,
        skipAuth: true,
        body: JSON.stringify({ name, email, password, captchaToken: token }),
      })
      setAuthSession(data)
      await navigate('/all-files')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Register failed')
      captcha.reset()
    } finally {
      setLoading(false)
    }
  }
  return {
    name,
    setName,
    email,
    setEmail,
    password,
    setPassword,
    loading,
    recaptchaRef: captcha.elementRef,
    submit,
  }
}

export function RegisterPage() {
  const [error, setError] = useState('')
  const registrationOpen = useRegistrationAvailability()
  const { name, setName, email, setEmail, password, setPassword, loading, recaptchaRef, submit } =
    useRegistrationForm(setError)

  return (
    <AuthFrame title="Create account">
      <form onSubmit={(event) => void submit(event)} className="mt-6 grid gap-4">
        <CredentialField label="Name" value={name} onChange={setName} />
        <CredentialField label="Email" type="email" value={email} onChange={setEmail} />
        <CredentialField
          label="Password"
          type="password"
          minLength={8}
          value={password}
          onChange={setPassword}
        />
        {isRegistrationCaptchaRequired ? (
          <div className="min-h-[78px] overflow-hidden rounded-xl bg-slate-50 p-2">
            <div ref={recaptchaRef} />
          </div>
        ) : null}
        {!registrationOpen ? (
          <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-700">
            Registration is disabled on this server. Ask the administrator to create your account.
          </p>
        ) : null}
        {error ? <p className="rounded-xl bg-red-50 p-3 text-sm text-red-600">{error}</p> : null}
        <Button type="submit" disabled={loading || !registrationOpen}>
          {loading ? 'Creating...' : 'Create Account'}
        </Button>
      </form>
      <GoogleSignIn registration disabled={!registrationOpen} setError={setError} />
      <p className="mt-5 text-center text-sm text-slate-500">
        Already registered?{' '}
        <Link className="font-bold text-blue-600" to="/login">
          Login
        </Link>
      </p>
    </AuthFrame>
  )
}
