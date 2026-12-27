import { runVectorSync } from '../vector-sync.js'
import type { VectorConfig } from './types.js'

export async function runVectorIndexer({
  config,
  signal,
}: {
  config: VectorConfig | undefined
  signal?: AbortSignal
}): Promise<void> {
  if (!config) throw new Error('Vector indexing configuration is unavailable')
  await runVectorSync(config, { standalone: true, signal })
}

async function main() {
  const { vectorConfig } = await import('./config.js')
  const { prisma } = await import('../../../config/prisma.js')
  const { loadHistoricalProfiles } = await import('../profiles.js')
  const stop = new AbortController()
  const shutdown = () => stop.abort()
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  try {
    await loadHistoricalProfiles()
    await runVectorIndexer({ config: vectorConfig(), signal: stop.signal })
  } finally {
    await prisma.$disconnect()
  }
}

if (require.main === module) {
  void main().catch(() => {
    console.error('[ai] Vector indexer stopped unexpectedly.')
    process.exitCode = 1
  })
}
