import { privateResponse } from '../../middleware/private-response.middleware.js'
import { installDependencies } from '../compression/dependencies.js'
import { delayAi, retireAi } from './compression.js'
import { installEvidenceSearch } from '../files/search.js'
import { galleryLabels, searchLabels } from './label-search.js'
import express from 'express'
import { aiAdminRouter } from './admin.routes.js'
import { aiRoutingRouter } from './routing.routes.js'
import { automationRouter } from './automation.routes.js'
import { profilesRouter } from './profiles.routes.js'
import { syncProfiles } from './profiles.js'
import { workerAuthRouter } from './worker-auth.js'
import { inputRouter } from './input.routes.js'
import { jobRouter } from './job.routes.js'
import { notifyQueue, startQueue } from './queue.js'
import { aiConfig } from './config.js'
import { preparedInputCutoff } from './prepared-input-policy.js'
import { faceEventsCutoff } from './still-preview-remote.js'
import { startPreparedInputWorker } from './prepared-input-worker.js'
import { vectorConfig } from './vector/config.js'
import { vectorRouter } from './vector.routes.js'
import { startSync } from './vector-sync.js'

import { peopleConfig } from './people/config.js'
import { peopleRouter } from './people.routes.js'
import { startPeople } from './people-sync.js'
import { startThumbnailWorker } from './people-thumbnail-worker.js'
import { registerPeopleReplicas } from '../thumbnail-replicas/runtime.js'
import { resolvePeopleCovers } from './people-thumbnail-batch.js'
import { installPeopleThumbnails } from '../media/people-thumbnails.js'
import { prisma } from '../../config/prisma.js'

import { ensureDefaultTaxonomy } from './taxonomy-repository.js'
import { taxonomyAdminRouter, taxonomyWorkerRouter } from './taxonomy.routes.js'
import { tasks } from './tasks.js'

export const workerTasks: readonly string[] = tasks

const workerMount = '/worker/v2/ai'
let wakeThumbnailWorker: (() => void) | undefined

function configure() {
  const vectors = vectorConfig()
  return { vectors, people: peopleConfig(vectors) }
}

let configured: ReturnType<typeof configure> | undefined

export async function initialize() {
  preparedInputCutoff(aiConfig.preparedPreviewsAfter)
  faceEventsCutoff(aiConfig.faceEventsNotBefore)
  await syncProfiles()
  configured = configure()
}

function configuration() {
  if (!configured) throw new Error('AI extension is not initialized')
  return configured
}

export function start() {
  const { vectors, people } = configuration()
  // DESIGN: Seed at startup; reads also recover an empty taxonomy table.
  void ensureDefaultTaxonomy().catch(() => undefined)
  startQueue()
  startPreparedInputWorker(() => { void notifyQueue() })
  if (vectors && vectors.indexingMode !== 'dedicated') startSync(vectors)
  if (people) {
    startPeople(people)
    wakeThumbnailWorker = startThumbnailWorker(people)
  }
}

export function mount(app: express.Router) {
  const { vectors, people } = configuration()
  if (people) registerPeopleReplicas(resolvePeopleCovers)
  if (people) installPeopleThumbnails({
    enabled: async userId => !!(await prisma.user.findFirst({
      where: { id: userId, role: 'admin', status: 'active', aiVectorPolicy: { face: true }, aiPeopleState: { enabled: true } },
      select: { id: true },
    })),
    generateMissing: () => wakeThumbnailWorker?.(),
  })
  installDependencies({ delayAi, retireAi })
  installEvidenceSearch(searchLabels, galleryLabels)
  // WHY: Enrollment, credentials, leases and analysis must remain private, even on errors.
  app.use([workerMount, '/system/ai'], privateResponse())
  // WHY: Completion accepts up to 16 faces × 512 finite components plus JSON overhead.
  app.post(`${workerMount}/jobs/:id/complete`, express.json({ limit: '256kb', inflate: false }))
  app.use([workerMount, '/system/ai'], express.json({ limit: '64kb', inflate: false }))
  app.use(workerMount, workerAuthRouter, taxonomyWorkerRouter(), inputRouter, jobRouter)
  if (vectors) app.use('/system/ai/vector', vectorRouter(vectors))
  if (people) app.use('/system/ai/people', peopleRouter(people))
  app.use('/system/ai/routing', aiRoutingRouter)
  app.use('/system/ai', profilesRouter(people !== undefined), taxonomyAdminRouter(), automationRouter, aiAdminRouter)
}
