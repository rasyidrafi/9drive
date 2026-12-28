import { useMemo } from 'react'
import { Link, NavLink, Outlet, useOutletContext } from 'react-router'
import { peopleRoute, usePeopleAccess, type PeopleAccess } from '@people-extension'
import { BrandLogo } from '@/components/drive/BrandLogo'
import { LayoutCounts } from '@/components/ui/layout-counts'
import type { AuthUser } from '@/lib/auth'
import { DriveAccountMenu } from './drive-account-menu'
import { useDriveAccounts, useDriveUser, useDriveWindowEvents } from './drive-layout-state'
import { useMastheadPanels } from './drive-masthead-panels'
import { useDriveWorkspace, type WorkspaceAccount } from './drive-workspace'
import { DriveSearch } from './DriveSearch'
import { UploadStatus } from './UploadStatus'
import './drive-layout.css'

const tabs = [
  ['My drive', '/all-files'], ['Recent', '/recent'], ['Gallery', '/gallery'], ['Shared', '/shared'],
  ['Starred', '/starred'], ['Trash', '/trash'],
]

export type DriveLayoutContext = { accounts: WorkspaceAccount[]; peopleAccess: PeopleAccess }

export function useDriveLayoutActions() {
  return useOutletContext<DriveLayoutContext>()
}

function DriveMasthead({ context, user, workspace }: {
  context: DriveLayoutContext
  user: AuthUser | null
  workspace: ReturnType<typeof useDriveWorkspace>
}) {
  const { searchKey, panel, setPanel, accountRef, searchRef } = useMastheadPanels()
  const { accounts, peopleAccess } = context
  return <header className="folio-masthead">
    <div className="folio-container folio-bar">
      <Link className="folio-brand" to="/all-files" aria-label="9Drive home"><BrandLogo />9Drive</Link>
      <nav aria-label="Drive" className="folio-tabs">
        {tabs.map(([label, href]) => <NavLink key={href} to={href}>{label}</NavLink>)}
        {peopleAccess.state === 'available' && <PeopleTab route={peopleRoute} />}
      </nav>
      <DriveSearch key={searchKey} ref={searchRef} accounts={accounts} open={panel === 'filters'} onOpenChange={open => setPanel(open ? 'filters' : null)} />
      <DriveAccountMenu user={user} workspace={workspace} accountRef={accountRef} open={panel === 'account'}
        onToggle={() => setPanel(panel === 'account' ? null : 'account')} />
    </div>
  </header>
}

function PeopleTab({ route }: { route: { path: string } | undefined }) {
  return route === undefined ? null : <NavLink to={route.path}>People</NavLink>
}

export function DriveLayout() {
  const libraryRevision = useDriveWindowEvents()
  const { user, adminId, layoutCounts } = useDriveUser()
  const peopleAccess = usePeopleAccess(adminId)
  const workspace = useDriveWorkspace()
  const accounts = useDriveAccounts(workspace.storage?.accounts)
  const context = useMemo(() => ({ accounts, peopleAccess }), [accounts, peopleAccess])
  return <>
    <DriveMasthead context={context} user={user} workspace={workspace} />
    <main className="folio-container">
      <LayoutCounts.Provider value={layoutCounts}><Outlet key={libraryRevision} context={context} /></LayoutCounts.Provider>
    </main>
    <UploadStatus />
  </>
}
