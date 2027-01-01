export const aiConfig = {
  get redisHost() {
    return process.env.AI_REDIS_HOST
  },
  get videoFaceAnalysis() {
    return process.env.VIDEO_FACE_ANALYSIS_ENABLED === 'true'
  },
  get preparedPreviewsAfter() {
    return process.env.AI_PREPARED_PREVIEWS_AFTER
  },
  get faceEventsNotBefore() {
    return process.env.AI_FACE_EVENTS_NOT_BEFORE
  },
  get additionalProfiles() {
    return process.env.AI_PROFILES ?? '[]'
  },
}
