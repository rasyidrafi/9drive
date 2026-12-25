import { compressionRouter } from './modules/compression/admin.js'
import { compressionWorker } from './modules/compression/worker.js'
import { previewRouter } from './modules/compression/preview.js'
import { installDependencies } from './modules/compression/dependencies.js'
import { startCompression } from './modules/compression/maintenance.js'
import { workerRouter } from './modules/media/worker.js'
import { adminRouter } from './modules/media/admin.js'
import { startMediaQueue } from './modules/media/queue.js'
import { startCleanup } from './modules/media/storage.js'
import { requireAdmin, requireAuth } from './middleware/auth.middleware.js'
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

export const app = express()
app.set('trust proxy', true)

app.use(observeRequests)
app.use(cors({ origin: env.FRONTEND_URL, exposedHeaders: ['Retry-After', 'ETag'] }))
// Only this composition point may load the optional package. Keep it out of
// the core TypeScript graph and fail startup if explicitly enabled but absent.
type Extension = { mount(app: express.Express): void; start(): void }
const ai: Extension | undefined = env.AI_ENABLED ? require('./modules/ai/index.js') : undefined
export function startExtensions() {
  startCompression()
  startMediaQueue()
  startCleanup()
  ai?.start()
}
if (ai) {
  installDependencies(require('./modules/ai/compression.js'))
  ai.mount(app)
}
else {
  // Don't fall through to /system's catch-all authentication or parse worker payloads.
  app.use(['/worker/v1', '/system/ai'], (_req, res) => res.sendStatus(404))
}
app.use(express.json({ limit: '1mb' }))
app.use('/compression-worker/v1', compressionWorker)
app.use('/compression', previewRouter, compressionRouter)
app.use('/media-worker/v1', workerRouter)
app.use('/system/media', requireAuth, requireAdmin, adminRouter)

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
