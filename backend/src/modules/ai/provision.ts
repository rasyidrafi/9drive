// Operator-only installer, run inside the backend container. Only hashes cross
// this boundary. No admin JWT, provisioning endpoint or reusable setup secret.
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { grantSchema } from './tasks.js'

const schema = z.strictObject({
  owner: z.uuid().optional(), enable: z.boolean(),
  workers: z.array(z.strictObject({ name: z.string().min(1).max(80), grant: grantSchema, credentialHash: z.string().regex(/^[a-f0-9]{64}$/) })).min(1).max(6),
})
async function provision() {
  const { owner, workers, enable } = schema.parse(JSON.parse(readFileSync(0, 'utf8')))
  if (new Set(workers.map(w => w.grant.task)).size !== workers.length) throw new Error('Duplicate task')
  return prisma.$transaction(async tx => {
    const owners = await tx.user.findMany({ where: { id: owner, status: 'active', role: 'admin' }, select: { id: true }, take: 2 })
    if (owners.length !== 1) throw new Error('Specify one active administrator')
    const userId = owners[0].id
    const installed = []
    for (const { name, grant, credentialHash } of workers) {
      const managedKey = `local:${grant.task}`
      const fields = { name, grants: [grant], credentialHash, sessionHash: null, sessionExpiresAt: null, lastSeenAt: null }
      const row = await tx.registeredWorker.upsert({ where: { userId_managedKey: { userId, managedKey } },
        create: { userId, managedKey, status: enable ? 'active' : 'paused', ...fields },
        update: { ...fields, ...(enable ? { status: 'active' } : {}) }, select: { id: true } })
      installed.push({ workerId: row.id, grant })
    }
    return installed
  })
}
if (require.main === module) {
  provision().then(rows => console.log(JSON.stringify(rows))).catch(() => {
    console.error('Registration failed. Check the manifest, database and administrator selection.')
    process.exitCode = 1
  }).finally(() => prisma.$disconnect())
}
