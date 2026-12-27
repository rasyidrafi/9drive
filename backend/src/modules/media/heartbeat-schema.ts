import { z } from 'zod'

const MAX_CPU_PERCENT = 100
const MAX_HOST_ID_LENGTH = 128
const MAX_CAPABILITY_KEY_LENGTH = 128
const MAX_CAPABILITIES_BYTES = 16_384

export const resourceSchema = z.strictObject({
  cpuPercent: z.number().min(0).max(MAX_CPU_PERCENT).optional(),
  memoryBytes: z.number().int().nonnegative().optional(),
  memoryLimitBytes: z.number().int().nonnegative().optional(),
  gpuMemoryBytes: z.number().int().nonnegative().optional(),
  activeJobs: z.number().int().nonnegative().optional(),
  hostId: z.string().min(1).max(MAX_HOST_ID_LENGTH).optional(),
})

export const capabilitiesSchema = z.record(z.string().max(MAX_CAPABILITY_KEY_LENGTH), z.unknown())
  .refine(value => Buffer.byteLength(JSON.stringify(value)) <= MAX_CAPABILITIES_BYTES)
