import { Router } from 'express'
import { prisma } from '../../config/prisma.js'
import { requireAuth, authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'

export const auditLogRouter = Router()

auditLogRouter.get('/', requireAuth, async (req: AuthRequest, res) => {
  const logs = await prisma.auditLog.findMany({
    where: { userId: authenticatedUser(req).id },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 100
  })
  return res.json({ logs })
})
