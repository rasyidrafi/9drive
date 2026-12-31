export type GroupingLane = 'proposal' | 'linkage'

type CooldownEntry = { userId: string; lane: GroupingLane; attempts: number; retryAt: number; expiresAt: number }

const BASE_COOLDOWN_MS = 60_000
const MAX_COOLDOWN_MS = 300_000
const MEMORY_TTL_MS = 900_000
const MAX_COOLDOWN_ENTRIES = 1_024
const MAX_COOLDOWN_EXPONENT = Math.ceil(Math.log2(MAX_COOLDOWN_MS / BASE_COOLDOWN_MS))
const cooldowns = new Map<string, CooldownEntry>()

function cooldownKey({ userId, lane, evidence }: { userId: string; lane: GroupingLane; evidence: string }) {
  return JSON.stringify([userId, lane, evidence])
}

function pruneCooldowns(now: number) {
  for (const [key, entry] of cooldowns) if (entry.expiresAt <= now) cooldowns.delete(key)
}

export function groupingCooldownActive({ userId, lane, evidence, now = Date.now() }: {
  userId: string
  lane: GroupingLane
  evidence: string
  now?: number
}) {
  pruneCooldowns(now)
  const entry = cooldowns.get(cooldownKey({ userId, lane, evidence }))
  return entry !== undefined && entry.retryAt > now
}

export function recordGroupingFailure({ userId, lane, evidence, now = Date.now() }: {
  userId: string
  lane: GroupingLane
  evidence: string
  now?: number
}) {
  pruneCooldowns(now)
  const key = cooldownKey({ userId, lane, evidence })
  const previous = cooldowns.get(key)
  const attempts = previous !== undefined ? previous.attempts + 1 : 1
  const delay = Math.min(BASE_COOLDOWN_MS * 2 ** Math.min(attempts - 1, MAX_COOLDOWN_EXPONENT), MAX_COOLDOWN_MS)
  const retryAt = now + delay
  cooldowns.delete(key)
  cooldowns.set(key, { userId, lane, attempts, retryAt, expiresAt: now + MEMORY_TTL_MS })
  while (cooldowns.size > MAX_COOLDOWN_ENTRIES) {
    const oldest = cooldowns.keys().next().value
    if (oldest === undefined) break
    cooldowns.delete(oldest)
  }
  return retryAt
}

export function recordGroupingCapacity({ userId, lane, now = Date.now() }: {
  userId: string
  lane: GroupingLane
  now?: number
}) {
  pruneCooldowns(now)
  for (const [key, entry] of cooldowns) {
    if (entry.userId === userId && entry.lane === lane) cooldowns.delete(key)
  }
}
