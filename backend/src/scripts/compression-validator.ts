import { randomBytes } from 'node:crypto'

const SECRET_BYTES = 32

async function main() {
  // WHY: Shared backend configuration requires a JWT secret, but this process must not sign API tokens.
  process.env.JWT_ACCESS_SECRET = randomBytes(SECRET_BYTES).toString('hex')
  const { runValidator } = await import('../modules/compression/validation-loop.js')
  const { prisma } = await import('../config/prisma.js')
  const stop = new AbortController()
  const shutdown = () => stop.abort()
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  try {
    await runValidator({ standalone: true, signal: stop.signal })
  } finally {
    await prisma.$disconnect()
  }
}

void main().catch(() => {
  console.error('[compression] Validator stopped unexpectedly.')
  process.exitCode = 1
})
