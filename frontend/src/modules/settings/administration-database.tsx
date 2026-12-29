import { SettingsDetailHeader } from './detail'

export function DatabaseSettings() {
  return (
    <div className="storage-stack">
      <SettingsDetailHeader
        title="Database backups"
        description="MySQL backups and restores are managed outside 9Drive."
      />
      <p className="storage-meta">
        Ask your database administrator to arrange and verify MySQL backups and restores using your deployment’s operational procedures.
        Database backups cover metadata, not files stored in S3; protect and verify those separately.
      </p>
    </div>
  )
}
