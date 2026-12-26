import { useEffect, useLayoutEffect, useState, type RefObject } from 'react'
import { NavLink, useNavigate } from 'react-router'
import { Braces, Gauge, History, LogOut, Moon, Settings, Sun } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { useUploadActions } from '@/context/UploadContext'
import { apiFetch } from '@/lib/api'
import { clearAuthSession, type AuthUser } from '@/lib/auth'
import { getGravatarUrl } from '@/lib/gravatar'
import { WorkspaceInfo, type useDriveWorkspace } from './drive-workspace'

const AVATAR_SIZE_PX = 80
const accountLinks = [
  { label: 'Settings', icon: Settings, href: '/settings' },
  { label: 'Quota tracker', icon: Gauge, href: '/quota' },
  { label: 'Activity log', icon: History, href: '/activity' },
  { label: 'API keys', icon: Braces, href: '/api' },
]

function Avatar({ user }: { user: AuthUser | null }) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    let active = true
    void getGravatarUrl(user?.email, AVATAR_SIZE_PX).then(value => { if (active) setUrl(value) }).catch(() => undefined)
    return () => { active = false }
  }, [user?.email])
  const initial = [user?.name, user?.email].find(value => value != null && value !== '') ?? 'U'
  return url !== '' ? <img src={url} alt="" onError={() => setUrl('')} /> : initial.trim().charAt(0).toUpperCase()
}

function ThemeButton() {
  const [dark, setDark] = useState(false)
  useLayoutEffect(() => setDark(document.documentElement.classList.contains('dark')), [])
  function toggle() {
    document.documentElement.classList.toggle('dark', !dark)
    document.documentElement.classList.toggle('light', dark)
    localStorage.setItem('9drive:theme', dark ? 'light' : 'dark')
    document.querySelector('meta[name=theme-color]')?.setAttribute('content', dark ? '#f9f7ee' : '#14221d')
    setDark(!dark)
  }
  return <button type="button" onClick={toggle}>{dark ? <Sun /> : <Moon />}Switch to {dark ? 'light' : 'dark'} theme</button>
}

function useLogout() {
  const navigate = useNavigate()
  const uploads = useUploadActions()
  const [loggingOut, setLoggingOut] = useState(false)
  const [confirming, setConfirming] = useState(false)

  async function logout(cancelUploads: boolean) {
    if (loggingOut) return
    setLoggingOut(true)
    if (cancelUploads) await uploads.cancelAllUploads().catch(() => undefined)
    await apiFetch('/auth/logout', { method: 'POST' }).catch(() => undefined)
    clearAuthSession()
    await navigate('/login')
  }

  function requestLogout() {
    if (uploads.hasPendingUploads()) setConfirming(true)
    else void logout(false)
  }
  return { loggingOut, confirming, requestLogout, cancel: () => setConfirming(false), confirm: () => void logout(true) }
}

export function DriveAccountMenu({ user, workspace, open, onToggle, accountRef }: {
  user: AuthUser | null
  workspace: ReturnType<typeof useDriveWorkspace>
  open: boolean
  onToggle: () => void
  accountRef: RefObject<HTMLDivElement | null>
}) {
  const logout = useLogout()
  const { storage, breakdown } = workspace
  const name = user?.name ?? ''
  return <div className="folio-account" ref={accountRef}>
    <button type="button" className="folio-avatar" aria-label="Account" aria-expanded={open} onClick={onToggle}>
      <Avatar key={user?.email} user={user} />
    </button>
    {open && <div className="folio-popover folio-account-panel">
      <div className="folio-identity"><strong>{name === '' ? 'Account' : name}</strong><p>{user?.email}</p></div>
      {accountLinks.map(({ href, label, icon: Icon }) => (
        <NavLink key={href} to={href}><Icon />{href === '/settings' && user?.role === 'admin' ? 'Settings & administration' : label}</NavLink>
      ))}
      <ThemeButton />
      {storage && <WorkspaceInfo storage={storage} breakdown={breakdown} />}
      <button type="button" disabled={logout.loggingOut} onClick={logout.requestLogout}><LogOut />Log out</button>
    </div>}
    <Dialog open={logout.confirming} busy={logout.loggingOut} title="Stop remaining uploads and log out?"
      description="Files already uploaded will stay in your drive." onClose={logout.cancel}>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" disabled={logout.loggingOut} onClick={logout.cancel}>Keep uploading</Button>
        <Button type="button" variant="danger" loading={logout.loggingOut} onClick={logout.confirm}>Stop uploads and log out</Button>
      </div>
    </Dialog>
  </div>
}
