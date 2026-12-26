import { prisma } from '../config/prisma.js'

type AuditEntry = {
  action: string
  entityType: string
  entityId?: string
  metadata?: Record<string, unknown>
}

export async function createAuditLog(
  userId: string,
  { action, entityType, entityId, metadata }: AuditEntry,
) {
  try {
    await prisma.auditLog.create({
      data: {
        userId,
        action,
        entityType,
        entityId,
        metadata: metadata ? JSON.stringify(metadata) : undefined,
      },
    })
  } catch {
    console.error('Failed to create audit log.')
  }
}
