export function privateArtifactReclaimEndpointsSetting(): string | undefined {
  return process.env.PRIVATE_ARTIFACT_RECLAIM_ENDPOINTS
}
