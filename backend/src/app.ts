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

import { aiAdminRouter } from './modules/ai/admin.routes.js'
import { workerAuthRouter } from './modules/ai/worker-auth.js'
import { inputRouter } from './modules/ai/input.routes.js'
import { jobRouter } from './modules/ai/job.routes.js'

export const app = express()
app.set('trust proxy', true)

app.use(observeRequests)
app.use(cors({ origin: env.FRONTEND_URL }))
// Keep enrollment, credentials, leases and analysis private, including errors.
app.use(['/worker/v1', '/system/ai'], (_req, res, next) => {
  res.set('Cache-Control', 'private, no-store')
  next()
}, express.json({ limit: '64kb', inflate: false }))
app.use('/worker/v1', workerAuthRouter, inputRouter, jobRouter)
app.use('/system/ai', aiAdminRouter)
app.use(express.json({ limit: '1mb' }))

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
