export const aiConfig = {
  get externalClock() {
    return process.env.AI_CLOUD_CLOCK === 'external'
  },
  get redisHost() {
    return process.env.AI_REDIS_HOST
  },
  get videoFaceAnalysis() {
    return process.env.VIDEO_FACE_ANALYSIS_ENABLED === 'true'
  },
  get additionalProfiles() {
    return process.env.AI_PROFILES ?? '[]'
  },
}
