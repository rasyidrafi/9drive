/* WHY: Operator-only installer, run inside the backend container. Only hashes cross
 * this boundary. No admin JWT, provisioning endpoint or reusable setup secret. */
import { json } from 'node:stream/consumers'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { isApprovedGrant } from './enrollment.js'
import { MAX_ACTIVE_PROFILES } from './profile-spec.js'
import { syncProfiles } from './profiles.js'
import { localWorkerKey } from './routing.js'
import { grantSchema, modelAgnosticTasks } from './tasks.js'

const MAX_WORKER_NAME_LENGTH = 80
const MAX_PROVISION_WORKERS = MAX_ACTIVE_PROFILES + modelAgnosticTasks.length
const schema = z.strictObject({
  owner: z.uuid().optional(),
  enable: z.boolean(),
  workers: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(MAX_WORKER_NAME_LENGTH),
        grant: grantSchema,
        credentialHash: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    )
    .min(1)
    .max(MAX_PROVISION_WORKERS),
})
async function provision() {
  const { owner, workers, enable } = schema.parse(await json(process.stdin))
  if (new Set(workers.map(({ grant }) => localWorkerKey(grant))).size !== workers.length)
    throw new Error('Duplicate managed worker')
  await syncProfiles()
  if (!workers.every(({ grant }) => isApprovedGrant(grant))) throw new Error('Unapproved worker profile')
  return await prisma.$transaction(async (tx) => {
    const owners = await tx.user.findMany({
      where: { id: owner, status: 'active', role: 'admin' },
      select: { id: true },
      take: 2,
    })
    if (owners.length !== 1) throw new Error('Specify one active administrator')
    const userId = owners[0].id
    const installed = []
    for (const { name, grant, credentialHash } of workers) {
      const managedKey = localWorkerKey(grant)
      const fields = {
        name,
        grants: [grant],
        credentialHash,
        sessionHash: null,
        sessionExpiresAt: null,
        lastSeenAt: null,
      }
      const row = await tx.registeredWorker.upsert({
        where: { userId_managedKey: { userId, managedKey } },
        create: { userId, managedKey, status: enable ? 'active' : 'paused', ...fields },
        update: { ...fields, ...(enable ? { status: 'active' } : {}) },
        select: { id: true },
      })
      installed.push({ workerId: row.id, grant })
    }
    return installed
  })
}
if (require.main === module) {
  void provision()
    .then((rows) => {
      process.stdout.write(`${JSON.stringify(rows)}\n`)
    })
    .catch(() => {
      console.error(
        'Registration failed. Check the manifest, database and administrator selection.',
      )
      process.exitCode = 1
    })
    .finally(() => prisma.$disconnect())
}
