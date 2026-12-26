import { privateResponse } from '../../middleware/private-response.middleware.js'
import { aiConfig } from './config.js'
import { installDependencies } from '../compression/dependencies.js'
import { delayAi, retireAi } from './compression.js'
import { installEvidenceSearch } from '../files/search.js'
import { galleryLabels, searchLabels } from './label-search.js'
import { startCloudScheduler } from './cloud-scheduler.js'
import express from 'express'
import { aiAdminRouter } from './admin.routes.js'
import { automationRouter } from './automation.routes.js'
import { workerAuthRouter } from './worker-auth.js'
import { inputRouter } from './input.routes.js'
import { jobRouter } from './job.routes.js'
import { startQueue } from './queue.js'
import { vectorConfig } from './vector/config.js'
import { vectorRouter } from './vector.routes.js'
import { startSync } from './vector-sync.js'

import { peopleConfig } from './people/config.js'
import { peopleRouter } from './people.routes.js'
import { startPeople } from './people-sync.js'
import { startThumbnailWorker } from './people-thumbnail-worker.js'

import { ensureDefaultTaxonomy } from './taxonomy-repository.js'
import { taxonomyAdminRouter, taxonomyWorkerRouter } from './taxonomy.routes.js'

const vectors = vectorConfig()
const people = peopleConfig(vectors)
export function start() {
  // DESIGN: Seed at startup; reads also recover an empty taxonomy table.
  void ensureDefaultTaxonomy().catch(() => undefined)
  startQueue()
  if (!aiConfig.externalClock) startCloudScheduler()
  if (vectors) startSync(vectors)
  if (people) {
    startPeople(people)
    startThumbnailWorker(people)
  }
}

export function mount(app: express.Express) {
  installDependencies({ delayAi, retireAi })
  installEvidenceSearch(searchLabels, galleryLabels)
  // WHY: Enrollment, credentials, leases and analysis must remain private, even on errors.
  app.use(['/worker/v1', '/system/ai'], privateResponse())
  // WHY: Completion accepts up to 16 faces × 512 finite components plus JSON overhead.
  app.post('/worker/v1/jobs/:id/complete', express.json({ limit: '256kb', inflate: false }))
  app.use(['/worker/v1', '/system/ai'], express.json({ limit: '64kb', inflate: false }))
  app.use('/worker/v1', workerAuthRouter, taxonomyWorkerRouter(), inputRouter, jobRouter)
  if (vectors) app.use('/system/ai/vector', vectorRouter(vectors))
  if (people) app.use('/system/ai/people', peopleRouter(people))
  app.use('/system/ai', taxonomyAdminRouter(), automationRouter, aiAdminRouter)
}
