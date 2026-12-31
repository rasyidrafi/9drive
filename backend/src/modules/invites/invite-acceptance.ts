import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { emptyTargetId } from './invite-listing.js'

const maxTransactionAttempts = 3

export async function withInviteAcceptanceTransaction<T>(run: (tx: Prisma.TransactionClient) => Promise<T>) {
  // WHY: A sent invite's email lookup must serialize with account creation and its acceptance update.
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(run, { isolationLevel: 'Serializable' })
    } catch (error) {
      if (attempt >= maxTransactionAttempts || !(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2034') throw error
    }
  }
}

export async function createUserWithInviteAcceptance(data: Prisma.UserCreateInput) {
  return await withInviteAcceptanceTransaction(async (tx) => {
    const user = await tx.user.create({ data })
    await tx.workspaceInvite.updateMany({
      where: { inviteeEmail: user.email, status: 'pending', revokedAt: null, targetId: { not: emptyTargetId } },
      data: { status: 'accepted', acceptedAt: user.createdAt },
    })
    return user
  })
}
