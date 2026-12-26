import { apiFetch } from '@/lib/api'
import { discardPeopleThumbnails } from '@/lib/thumbnail-session'
import { createMachineLearningApi } from './machine-learning'
import { createVectorIndexApi } from './vector-index-settings'

export const api = createMachineLearningApi(apiFetch)
export const vectorIndexApi = createVectorIndexApi(apiFetch, discardPeopleThumbnails)
