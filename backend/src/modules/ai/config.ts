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
  get additionalProfiles() {
    return process.env.AI_PROFILES ?? '[]'
  },
}
