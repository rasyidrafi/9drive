import { useState, type ReactNode } from 'react'
import { HardDrive, Images, UserRound, Cpu } from 'lucide-react'
import { Link, useLocation } from 'react-router'
import { Bone } from '@/components/ui/skeleton'
import { Button } from '@/components/ui/button'
import { PageHeader } from '@/components/drive/PageHeader'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { adminSectionId, adminSections, ProcessingAccessLoading, ProcessingPanel, SettingsAdministration } from '@/modules/settings/administration'
import { parseSettingsHash, resolveSettingsSection } from '@/modules/settings/navigation'
import { SettingsDetailHeader, SettingsRefreshScope } from '@/modules/settings/detail'
import { StorageManagement } from '@/modules/settings/administration-settings-storage'
import { useHashScroll, useSettingsProfile } from '@/modules/settings/administration-settings-profile-state'
import { PersonalWorkers } from '@/modules/settings/personal-workers'

const baseSections = [
  { id: 'profile', label: 'Profile', icon: UserRound },
  { id: 'storage', label: 'Storage', icon: HardDrive },
]

type SettingsProfile = ReturnType<typeof useSettingsProfile>

function nonEmpty(value: string | null | undefined, fallback: string) {
  return value !== undefined && value !== null && value !== '' ? value : fallback
}

function resolveActiveSection(hash: string, profile: SettingsProfile) {
  return resolveSettingsSection(hash, { isAdmin: profile.isAdmin, adminReady: profile.roleConfirmed })
}

function avatarInitial(profile: SettingsProfile) {
  const seed = nonEmpty(profile.user?.name, nonEmpty(profile.email, '?'))
  return nonEmpty(seed.trim().charAt(0).toUpperCase(), '?')
}

function SidebarIdentity({ profile }: { profile: SettingsProfile }) {
  const name = nonEmpty(profile.user?.name, 'Your account')
  return <div className="storage-identity settings-user">
    {profile.avatar !== '' ? <img src={profile.avatar} alt="" className="storage-avatar" onError={profile.clearAvatar} />
      : <span className="storage-avatar" aria-hidden="true">{avatarInitial(profile)}</span>}
    <div><strong>{name}</strong><p className="storage-meta">{profile.isAdmin ? 'Administrator' : profile.email}</p></div>
  </div>
}

function AdminSectionPlaceholder({ profile }: { profile: SettingsProfile }) {
  if (profile.roleConfirmed || profile.user?.role !== 'admin' || profile.profileError !== '') return null
  return <div className="settings-admin-placeholder" aria-hidden="true">
    {adminSections.map((item) => <Bone key={item.id} h={14} w={116} />)}
  </div>
}

function SidebarNav({ profile, active }: { profile: SettingsProfile; active: string }) {
  const sections = profile.isAdmin ? [...baseSections, ...adminSections] : [...baseSections, { id: 'compression', label: 'Processing', icon: Images }, ...(profile.roleConfirmed ? [{ id: 'workers', label: 'Workers', icon: Cpu }] : [])]
  return <nav className="settings-nav" aria-label="Settings sections">
    <SidebarIdentity profile={profile} />
    <AdminSectionPlaceholder profile={profile} />
    {sections.map(({ id, icon: Icon, label }) => <div key={id}>
      {id === 'google-oauth' && <h2>Administration</h2>}
      <Link to={`#${id}`} aria-current={active === id ? 'page' : undefined}><Icon size={16} aria-hidden="true" />{label}</Link>
    </div>)}
  </nav>
}

function SettingsSidebar({ profile, active }: { profile: SettingsProfile; active: string }) {
  return <div className="settings-sidebar">
    <PageHeader title="Settings" />
    <SidebarNav profile={profile} active={active} />
  </div>
}

function ProfileSection({ profile }: { profile: SettingsProfile }) {
  return <section className="storage-stack" aria-label="Profile">
    <SettingsDetailHeader title="Profile" />
    <dl className="storage-stack">
      <div><dt className="storage-meta">Name</dt><dd>{nonEmpty(profile.user?.name, 'Not set')}</dd></div>
      <div><dt className="storage-meta">Email</dt><dd>{profile.email}</dd></div>
      {profile.roleConfirmed ? <div><dt className="storage-meta">Role</dt><dd>{profile.isAdmin ? 'Administrator' : 'Member'}</dd></div>
        : <div><dt className="storage-meta">Role</dt><dd><Bone w={110} h={14} /></dd></div>}
    </dl>
  </section>
}

function ProfileErrorAlert({ profile }: { profile: SettingsProfile }) {
  if (profile.profileError === '') return null
  return <div className="storage-row"><StorageNotice feedback={{ text: profile.profileError, error: true }} />
    <Button type="button" variant="outline" size="sm" onClick={profile.retry}>Retry profile</Button>
  </div>
}

function PageLink({ to, className, children }: { to: string; className?: string; children: ReactNode }) {
  return <Link className={className} to={to}>{children}</Link>
}

function processingAccess(hash: string, profile: SettingsProfile) {
  const section = adminSectionId(hash)
  const checkingThumbnails = section === 'processing' && !profile.roleConfirmed && !profile.profileError && parseSettingsHash(hash)?.tab === 'thumbnails'
  return { checkingThumbnails, admin: checkingThumbnails ? undefined : section }
}

function PersonalPanels({ active, profile }: { active: string; profile: SettingsProfile }) {
  return <>
    {active === 'profile' && <ProfileSection profile={profile} />}
    {!profile.isAdmin && <SettingsRefreshScope scope="processing-compression">
      <ProcessingPanel tab="compression" tabs={['compression']} active={active === 'compression'} />
    </SettingsRefreshScope>}
    {profile.roleConfirmed && !profile.isAdmin && <PersonalWorkers />}
  </>
}

export function SettingsPage() {
  const hash = useLocation().hash.slice(1)
  const profile = useSettingsProfile()
  const [googleAvailable, setGoogleAvailable] = useState<boolean | 'unknown' | null>(null)
  const active = resolveActiveSection(hash, profile)
  const { checkingThumbnails, admin } = processingAccess(hash, profile)
  const checkingGoogle = profile.profileError === '' && profile.user?.role === 'admin' && googleAvailable === null
  useHashScroll(hash)
  return <div className="storage-page">
    <ProfileErrorAlert profile={profile} />
    <div className="settings-layout">
      <SettingsSidebar profile={profile} active={active} />
      <div className="settings-content" key={profile.user?.id}>
        <PersonalPanels active={active} profile={profile} />
        {checkingThumbnails && <ProcessingAccessLoading />}
        <StorageManagement active={active} admin={admin} isAdmin={profile.isAdmin} roleConfirmed={profile.roleConfirmed}
          profileError={profile.profileError} googleAvailable={googleAvailable} checkingGoogle={checkingGoogle} LinkComponent={PageLink} />
        {profile.isAdmin && <SettingsAdministration active={active} onGoogleAvailability={setGoogleAvailable} />}
      </div>
    </div>
  </div>
}
