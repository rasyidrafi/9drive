import { type FormEvent, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { AuthFrame } from '@/components/auth/AuthFrame'
import { CredentialField } from '@/components/auth/CredentialField'
import { GoogleSignIn } from '@/components/auth/GoogleSignIn'
import { Button } from '@/components/ui/button'
import { apiFetch, browserSessionRequest } from '@/lib/api'
import { type AuthSession, setAuthSession } from '@/lib/auth'

export function LoginPage() {
  const navigate = useNavigate()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    setLoading(true)
    setError('')
    try {
      const data = await apiFetch<AuthSession>('/auth/login', {
        ...browserSessionRequest,
        skipAuth: true,
        body: JSON.stringify({ email, password }),
      })
      setAuthSession(data)
      await navigate('/all-files')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Login failed')
    } finally {
      setLoading(false)
    }
  }

  return (
    <AuthFrame title="Sign in">
      <form onSubmit={(event) => void submit(event)} className="mt-6 grid gap-4">
        <CredentialField label="Email" type="email" value={email} onChange={setEmail} />
        <CredentialField label="Password" type="password" value={password} onChange={setPassword} />
        {error ? <p className="rounded-xl bg-red-50 p-3 text-sm text-red-600">{error}</p> : null}
        <Button type="submit" disabled={loading}>{loading ? 'Logging in...' : 'Login'}</Button>
      </form>
      <GoogleSignIn setError={setError} />
      <p className="mt-5 text-center text-sm text-slate-500">
        No account?{' '}
        <Link className="font-bold text-blue-600" to="/register">
          Register
        </Link>
      </p>
    </AuthFrame>
  )
}
