import { useEffect, useLayoutEffect, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { getStoredUser, updateStoredUser, type AuthUser } from '@/lib/auth'
import { getGravatarUrl } from '@/lib/gravatar'
import { errorMessage } from '@/modules/storage/storage-feedback'

const GRAVATAR_SIZE_PX = 96

export function useSettingsProfile() {
  const [user, setUser] = useState<AuthUser | null>(getStoredUser)
  const [roleConfirmed, setRoleConfirmed] = useState(false)
  const [profileError, setProfileError] = useState('')
  const [profileAttempt, setProfileAttempt] = useState(0)
  const [avatar, setAvatar] = useState('')
  const email = user?.email
  const isAdmin = roleConfirmed && user?.role === 'admin'

  useEffect(() => {
    const controller = new AbortController()
    void apiFetch<{ user: AuthUser }>('/auth/me', { signal: controller.signal })
      .then(({ user: nextUser }) => {
        if (controller.signal.aborted) return
        updateStoredUser(nextUser)
        setUser(nextUser)
        setRoleConfirmed(true)
      })
      .catch((reason) => {
        if (!controller.signal.aborted)
          setProfileError(errorMessage(reason, 'Could not verify your profile.'))
      })
    return () => controller.abort()
  }, [profileAttempt])

  useEffect(() => {
    let active = true
    setAvatar('')
    void getGravatarUrl(email, GRAVATAR_SIZE_PX)
      .then((url) => {
        if (active) setAvatar(url)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [email])

  function retry() {
    setProfileError('')
    setProfileAttempt((value) => value + 1)
  }

  function clearAvatar() {
    setAvatar('')
  }

  return { user, email, isAdmin, roleConfirmed, profileError, avatar, retry, clearAvatar }
}

export function useHashScroll(hash: string) {
  useLayoutEffect(() => {
    if (hash !== '') window.scrollTo({ top: 0, behavior: 'instant' })
  }, [hash])
}
