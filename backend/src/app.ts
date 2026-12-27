import { createRequire } from 'node:module'
import { HTTP } from './utils/http-status.js'
import { compressionRouter } from './modules/compression/admin.routes.js'
import { previewRouter } from './modules/compression/preview.routes.js'
import { startCompression } from './modules/compression/maintenance.js'
import { startProcessingCleanup } from './modules/workers/processing-cleanup.js'
import { ownerWorkerRouter, workerRegistryRouter } from './modules/workers/registry.routes.js'
import { adminRouter, ownerMediaRouter } from './modules/media/admin.routes.js'
import { startMediaQueue } from './modules/media/queue.js'
import { startCleanup } from './modules/media/storage.js'
import { requireActiveOwner, requireAdmin, requireAuth } from './middleware/auth.middleware.js'
import cors from 'cors'
import express from 'express'
import { env } from './config/env.js'
import { errorMiddleware } from './middleware/error.middleware.js'
import { authRouter } from './modules/auth/auth.routes.js'
import { providerConfigRouter } from './modules/provider-configs/provider-config.routes.js'
import { connectedAccountRouter } from './modules/connected-accounts/connected-account.routes.js'
import { storageRouter } from './modules/storage/storage.routes.js'
import { uploadRouter } from './modules/uploads/upload.routes.js'
import { libraryRouter } from './modules/library/library.routes.js'
import { galleryRouter } from './modules/gallery/gallery.routes.js'
import { fileRouter } from './modules/files/file.routes.js'
import { folderRouter } from './modules/folders/folder.routes.js'
import { publicRouter } from './modules/public/public.routes.js'
import { inviteRouter } from './modules/invites/invite.routes.js'
import { apiKeyRouter } from './modules/api-keys/api-key.routes.js'
import { publicApiRouter } from './modules/public-api/public-api.routes.js'
import { auditLogRouter } from './modules/audit-logs/audit-log.routes.js'
import { operationsRouter } from './modules/operations/operations.routes.js'
import { observeRequests } from './modules/operations/operations.tracker.js'
import { systemRouter } from './modules/system/system.routes.js'
import { createWorkerV2Router } from './modules/workers/v2.routes.js'

export const app = express()
app.set('trust proxy', true)

app.use(observeRequests)
app.use(cors({ origin: new URL(env.FRONTEND_URL).origin, credentials: true, exposedHeaders: ['Retry-After', 'ETag'] }))

// DESIGN: load AI only at the composition root, outside the core TypeScript graph.
type Extension = { mount(app: express.Express): void; start(): void; workerTasks: readonly string[] }
function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(task => typeof task === 'string')
}
function isExtension(value: unknown): value is Extension {
  return typeof value === 'object' && value !== null
    && 'mount' in value && typeof value.mount === 'function'
    && 'start' in value && typeof value.start === 'function'
    && 'workerTasks' in value && isStringArray(value.workerTasks)
}

function loadExtension() {
  if (!env.AI_ENABLED) return undefined
  const loadOptionalModule = createRequire(__filename)
  const extension: unknown = loadOptionalModule('./modules/ai/index.js')
  if (!isExtension(extension)) throw new Error('Invalid AI extension')
  return extension
}

const ai = loadExtension()

export function startExtensions() {
  startCompression()
  startProcessingCleanup()
  startMediaQueue()
  startCleanup()
  ai?.start()
}
if (ai) {
  ai.mount(app)
}
else {
  // WHY: Disabled AI endpoints must not fall through to /system auth or parse worker payloads.
  app.use(['/worker/v2/ai', '/system/ai'], (_req, res) => res.sendStatus(HTTP.NOT_FOUND))
}
app.use(express.json({ limit: '1mb' }))
app.use('/worker/v2', createWorkerV2Router({ aiTasks: ai?.workerTasks }))
app.use('/compression', previewRouter, compressionRouter)
app.use('/system/media', requireAuth, requireAdmin, adminRouter)
app.use('/system/workers', workerRegistryRouter)
app.use('/me/workers', ownerWorkerRouter)
app.use('/me/media', requireAuth, requireActiveOwner, ownerMediaRouter)

app.get('/health', (_req, res) => res.json({ status: 'ok' }))
app.use(operationsRouter)
app.use('/api', publicApiRouter)
app.use('/public', publicRouter)
app.use('/auth', authRouter)
app.use('/api-keys', apiKeyRouter)
app.use('/provider-configs', providerConfigRouter)
app.use('/connected-accounts', connectedAccountRouter)
app.use('/storage', storageRouter)
app.use('/uploads', uploadRouter)
app.use('/files', fileRouter)
app.use('/library', libraryRouter)
app.use('/gallery', galleryRouter)
app.use('/folders', folderRouter)
app.use('/invites', inviteRouter)
app.use('/audit-logs', auditLogRouter)
app.use('/system', systemRouter)
app.use(errorMiddleware)
