export const aiConfig = {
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
