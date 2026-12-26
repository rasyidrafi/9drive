import { Router } from 'express'
import { z } from 'zod'
import { requireAdmin, requireAuth, type AuthRequest } from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { requireWorker } from './worker-auth.js'
import { listTaxonomyVersions, loadCurrentTaxonomy, loadTaxonomy } from './taxonomy-repository.js'

// DESIGN: Catalogue labels contain no owner data, but both mounts stay private and no-store.
// WHY: Only admins may pin an older taxonomy; workers always read the current version.

const versionQuery = z.strictObject({ version: z.coerce.number().int().min(1).optional() })

function parseQuery(value: unknown) {
  const result = versionQuery.safeParse(value)
  if (!result.success)
    throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid taxonomy request.')
  return result.data
}

export function taxonomyAdminRouter() {
  const router = Router()
  router.use(requireAuth, requireAdmin)
  router.get('/taxonomy', async (req: AuthRequest, res) => {
    const { version } = parseQuery(req.query)
    const doc = version === undefined ? await loadCurrentTaxonomy() : await loadTaxonomy(version)
    res.json({ taxonomy: doc })
  })
  router.get('/taxonomy/versions', async (_req: AuthRequest, res) => {
    res.json({ versions: await listTaxonomyVersions() })
  })
  return router
}

export function taxonomyWorkerRouter() {
  const router = Router()
  router.use(requireWorker)
  router.get('/taxonomy', async (_req, res) => {
    res.json({ taxonomy: await loadCurrentTaxonomy() })
  })
  return router
}
