import assert from 'node:assert/strict'

export const aiRegistration = { protocolVersion: 2, aiSchemaVersion: 4 }
export const completion = result => ({ schemaVersion: 4, result })

export function claimFrom({ job }) {
  if (!job) return job
  assert.equal(job.schemaVersion, 4)
  if (job.task === 'face.analysis' || job.task === 'image.embedding') {
    assert.ok(typeof job.profileDigest === 'string' && job.profileDigest.length === 64 &&
      /^[a-f0-9]{64}$/.test(job.profileDigest), 'pinned claim requires a lowercase hex profile digest')
  } else {
    assert.ok(!Object.hasOwn(job, 'profileDigest'), 'open-task claim must omit profileDigest')
  }
  return job
}

export async function readCatalog(getProfiles) {
  const { profiles } = await getProfiles()
  assert.ok(Array.isArray(profiles) && profiles.length > 0, 'AI profile catalog')
  assert.equal(new Set(profiles.map(row => row.id)).size, profiles.length, 'unique profile IDs')
  for (const row of profiles) {
    assert.match(row.id, /^[a-f0-9]{64}$/)
    assert.ok(row.label.length > 0 && Number.isInteger(row.dimension) && row.dimension > 0)
    assert.equal(typeof row.video, 'boolean')
    assert.ok(row.peoplePolicy === null || typeof row.peoplePolicy === 'string')
    for (const field of ['artifacts', 'vector', 'credentials']) {
      assert.ok(!Object.hasOwn(row, field), 'catalog exposes private profile data')
    }
  }
  return grant => {
    const profile = profiles.find(row => row.task === grant.task && row.modelId === grant.modelId &&
      row.modelRevision === grant.modelRevision)
    assert.ok(profile, `catalog missing fixture ${grant.task}`)
    return profile
  }
}
