import { Router, type Request, type Response } from 'express'
import { processingRouter } from './processing.routes.js'
import { compressionWorker } from '../compression/worker.routes.js'
import { workerRouter } from '../media/worker.routes.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { workerV2Discovery, type WorkerV2Discovery } from './v2.discovery.js'

export type WorkerV2RouterOptions = {
  media?: Router
  compression?: Router
  aiTasks?: readonly string[]
}

function sendDiscovery(discovery: WorkerV2Discovery) {
  return (_req: Request, res: Response) => {
    res.set('Cache-Control', 'private, no-store')
    res.json(discovery)
  }
}

export function createWorkerV2Router(options: WorkerV2RouterOptions = {}): Router {
  const { media = workerRouter, compression = compressionWorker, aiTasks } = options
  const discovery = workerV2Discovery({ aiTasks })
  const router = Router()
  const respond = sendDiscovery(discovery)
  router.get('/', respond)
  router.get('/tasks', respond)
  router.use('/processing', processingRouter)
  router.use('/media', media)
  router.use('/compression', compression)
  router.use(() => {
    throw new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
  })
  return router
}
