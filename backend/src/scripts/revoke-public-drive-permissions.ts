import { type drive_v3, google } from '../modules/google/google-sdk.js'
import { prisma } from '../config/prisma.js'
import { getAuthedGoogleClient } from '../modules/google/google.service.js'

// WHY: Legacy uploads granted public edit access. Keep reader links unless explicitly requested.
const args = new Set(process.argv.slice(2))
const dryRun = args.has('--dry-run')
const includeReaders = args.has('--all')

function shouldRevoke(permission: { type?: string | null; role?: string | null }) {
  if (permission.type !== 'anyone') return false
  return includeReaders || permission.role !== 'reader'
}

type Totals = { checked: number; revoked: number; failed: number }
type TrackedFile = { id: string; providerFileId: string }

async function checkPermissions(
  drive: drive_v3.Drive,
  { file, totals }: { file: TrackedFile; totals: Totals },
) {
  totals.checked += 1
  const fileId = file.providerFileId
  try {
    const { data } = await drive.permissions.list({ fileId, fields: 'permissions(id,type,role)' })
    for (const permission of data.permissions ?? []) {
      const permissionId = permission.id
      if (permissionId == null || permissionId === '' || !shouldRevoke(permission)) continue
      if (!dryRun) await drive.permissions.delete({ fileId, permissionId })
      totals.revoked += 1
      process.stdout.write(
        `  ${dryRun ? 'would revoke' : 'revoked'} anyone/${permission.role} on file ${file.id}\n`,
      )
    }
  } catch {
    totals.failed += 1
    console.error(`  failed on file ${file.id}`)
  }
}

async function main() {
  process.stdout.write(
    `Revoking public Google Drive permissions${dryRun ? ' (dry run)' : ''}; scope: ${includeReaders ? 'all public links' : 'public edit access only'}\n`,
  )
  const accounts = await prisma.connectedAccount.findMany({
    where: { provider: 'google_drive', status: 'connected' },
  })
  const totals = { checked: 0, revoked: 0, failed: 0 }

  for (const account of accounts) {
    let drive
    try {
      drive = google.drive({ version: 'v3', auth: await getAuthedGoogleClient(account) })
    } catch {
      console.error(`[${account.id}] skipped: could not authenticate`)
      continue
    }

    const files = await prisma.file.findMany({
      where: {
        connectedAccountId: account.id,
        provider: 'google_drive',
        status: { in: ['active', 'deleted'] },
      },
      select: { id: true, providerFileId: true },
    })
    process.stdout.write(`[${account.id}] checking ${files.length} file(s)\n`)

    for (const file of files) await checkPermissions(drive, { file, totals })
  }

  const { checked, revoked, failed } = totals
  process.stdout.write(
    `Done. Files checked: ${checked}. Permissions ${dryRun ? 'to revoke' : 'revoked'}: ${revoked}. Failures: ${failed}.\n`,
  )
}

main()
  .catch(() => {
    console.error('revoke-public-drive-permissions failed.')
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
