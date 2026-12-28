import dotenv from 'dotenv'
import { z } from 'zod'

dotenv.config()

const DEFAULT_APP_PORT = 4000
const MIN_SECRET_LENGTH = 32
const DEFAULT_ACCESS_TTL_SECONDS = 900
const DEFAULT_REFRESH_TTL_DAYS = 30
const GIBIBYTE = 1_073_741_824
const DEFAULT_UPLOAD_GIB = 5

const envSchema = z.object({
  COMPRESSION_TRUSTED_REVIEW: z.string().default('').transform(value => value.split(',').map(item => item.trim()).filter(Boolean))
    .pipe(z.array(z.uuid())),
  COMPRESSION_DIRECT_S3: z.string().default('').transform(value => value.split(',').map(item => item.trim()).filter(Boolean))
    .pipe(z.array(z.string().regex(/^[a-f0-9-]{36}@[a-z0-9.-]+$/))),
  COMPRESSION_VALIDATION_MODE: z.enum(['embedded', 'dedicated']).default('embedded'),
  AI_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === 'true'),
  DATABASE_URL: z.string().min(1),
  APP_HOST: z.ipv4().optional(),
  APP_PORT: z.coerce.number().default(DEFAULT_APP_PORT),
  FRONTEND_URL: z.string().url(),
  JWT_ACCESS_SECRET: z.string().min(MIN_SECRET_LENGTH),
  TOKEN_ENCRYPTION_KEY: z.string().min(MIN_SECRET_LENGTH),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().default(DEFAULT_ACCESS_TTL_SECONDS),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().default(DEFAULT_REFRESH_TTL_DAYS),
  MAX_UPLOAD_BYTES: z.coerce.number().default(DEFAULT_UPLOAD_GIB * GIBIBYTE),
  RECAPTCHA_SECRET_KEY: z.string().optional(),
  // WHY: When false, new accounts (email or Google) can only be created while the instance has no users.
  ALLOW_REGISTRATION: z.stringbool().default(true),
})

export const env = envSchema.parse(process.env)
