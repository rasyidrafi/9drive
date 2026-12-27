import type { ReactNode } from 'react'
import type { PeopleProfile } from './api'
import { AccessWithdrawal, ProfileLabels, useProfileLabels } from './profile-label-context'

export function ProfileLabelProvider({ profiles, onWithdrawal, children }: {
  profiles: readonly PeopleProfile[]; onWithdrawal: () => void; children: ReactNode
}) {
  return <AccessWithdrawal.Provider value={onWithdrawal}><ProfileLabels.Provider value={profiles}>{children}</ProfileLabels.Provider></AccessWithdrawal.Provider>
}

export function ProfileBadges({ profileIds }: { profileIds: readonly string[] }) {
  const labelFor = useProfileLabels()
  if (profileIds.length === 0) return null
  return <span className="flex flex-wrap gap-1" aria-label="Face models">
    {profileIds.map(id => <span key={id} className="rounded-md bg-inset px-1.5 py-0.5 text-xs text-dim break-all">{labelFor(id)}</span>)}
  </span>
}
