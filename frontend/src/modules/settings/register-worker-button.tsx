import { SettingsSectionTitle } from '@/components/ui/settings-section-header'
import { Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'

export function RegisterWorkerButton({
  disabled,
  openRegister,
}: {
  disabled: boolean
  openRegister: () => void
}) {
  return (
    <div className="storage-row">
      <div>
        <SettingsSectionTitle>External workers</SettingsSectionTitle>
        <p className="storage-meta">Your account only.</p>
      </div>
      <Button type="button" size="sm" disabled={disabled} onClick={openRegister}>
        <Plus size={16} aria-hidden="true" />
        Register worker
      </Button>
    </div>
  )
}
