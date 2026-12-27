import assert from 'node:assert/strict'
import { faceGrant, faceGrantS, faceGrantX, faceResult } from './face-fixture.mjs'
import { readCatalog } from './ai-fixture.mjs'

const fileName = n => `profile-fixture-${n}.png`
const name = 'Synthetic overlap identity'
const basis = Array.from({ length: 36 }, (_, i) => Number(i === 35))
const weak = dimension => {
  const result = faceResult([basis], dimension)
  result.faces[0].quality = Object.fromEntries(Object.keys(result.faces[0].quality).map(key => [key, 0.5]))
  return result
}

function exactStrongMatches(rows, expected) {
  // Search also returns lower-scoring results left by earlier fixture stages.
  const strong = rows.filter(hit => hit.score > 0.99).map(hit => hit.resultId)
  return strong.length === expected.length && new Set(strong).size === expected.length &&
    strong.every(resultId => expected.includes(resultId))
}

export async function peopleProfiles(ctx) {
  const { A, B, call, until, search, pollSearch, ownerIndex, jobOf, stage } = ctx
  const ai = (path, token, data, expected, method) => call(`/system/ai${path}`, token, data, expected, undefined, method)
  const pp = (path, data, expected, token = A, method) => ai(`/people${path}`, token, data, expected, method)
  const catalog = await readCatalog(() => ai('/profiles', A))
  const a = catalog(faceGrant)
  const s = catalog(faceGrantS)
  const x = catalog(faceGrantX)
  assert.ok(a.id !== s.id && a.dimension === 512 && s.dimension === 512 && a.peoplePolicy && s.peoplePolicy)
  assert.ok(x.dimension === 256 && x.peoplePolicy === null && a.video && !s.video)
  const path = profile => `/profiles/${profile.id}`
  const status = (profile, token = A) => ai(`${path(profile)}/status`, token)
  const identity = async (token = A) => {
    const list = await pp('/people/search?mode=unified', { q: name }, 200, token)
    assert.equal(list.total, 1, 'exactly one matching unified identity')
    const [card] = list.items
    assert.ok(card.kind === 'identity' && card.id === card.identityId)
    return card
  }
  const byProfile = async (profile, token = A) => (await pp(`/people?mode=byProfile&profileId=${profile.id}`, undefined, 200, token)).items
  const scoped = (operation, profile) => until(async () => pp(`/${operation}`, {
    revision: (await pp('/status')).revision, scope: 'profile', profileId: profile.id,
  }, [200, 409]), `People ${operation} profile`)
  const aResult = (n = 1) => jobOf(A, fileName(n), a.task, 'v1')
  const sResult = (n = 3) => jobOf(A, fileName(n), s.task, 's')
  const pollStrong = (resultId, expected, label) => pollSearch(A, resultId, 0,
    rows => exactStrongMatches(rows, expected), label)

  if (stage === 'people-offline') {
    await until(async () => !(await pp('/status')).healthy, 'People observes index outage')
    const linked = await identity()
    assert.equal(linked.photoCount, 4, 'linked People album remains readable during index outage')
    assert.equal((await identity(B)).photoCount, 2, 'second owner album remains readable during outage')
    await search(A, (await aResult()).resultId, 0, 10, 503)
    console.log('OK: historical People reads survive Qdrant outage; similarity returns unavailable')
    return
  }

  if (stage === 'people-recover') {
    const ar = await aResult()
    const sr = await sResult()
    const br = await jobOf(B, fileName(1), a.task, 'v1')
    const linked = await identity()
    const recoveredA = await Promise.all([aResult(2), aResult(3)])
    const recoveredS = await sResult(4)
    await pollStrong(ar.resultId, recoveredA.map(result => result.resultId), 'A searchable after Qdrant recovery')
    const preview = await ai(`${path(a)}/erase-preview`, A, {})
    assert.ok(preview.token && preview.results === (await status(a)).results && preview.results >= 3)
    await ai(`${path(a)}/erase`, B, { token: preview.token }, 409)
    await ai(`${path(a)}/erase`, A, { token: preview.token })
    await search(A, ar.resultId, 0, 10, 404)
    await until(async () => (await status(a)).disposition === 'archived' && !(await ownerIndex()).byResult.has(ar.resultId),
      'erase waits for physical cleanup')
    assert.equal((await status(a)).results, 0)
    assert.ok((await call('/files?q=profile-fixture-', A)).files.length >= 4, 'erase preserves original files')
    const remaining = await identity()
    assert.ok(remaining.id === linked.id && remaining.photoCount === 2 && remaining.profileIds.length === 1 && remaining.profileIds[0] === s.id,
      'erasing A leaves the same identity with its two S files')
    assert.equal((await identity(B)).photoCount, 2)
    assert.ok((await ownerIndex(true)).byResult.has(br.resultId), 'erase does not purge the second owner points in the same profile')
    await pollStrong(sr.resultId, [recoveredS.resultId], 'erase preserves S search')
    await scoped('retry', s)
    await scoped('reset', s)
    assert.equal((await pp('/people/search?mode=unified', { q: name })).total, 0, 'reset removes S People data')
    assert.equal((await status(s)).results, 2, 'People reset preserves the S inference results')
    await pollStrong(sr.resultId, [recoveredS.resultId], 'People reset leaves S vector search')
    assert.equal((await identity(B)).photoCount, 2)
    const image = await jobOf(A, 'people-1.png', 'image.embedding', 'v1')
    const imagePeer = await jobOf(A, 'people-2.png', 'image.embedding', 'v1')
    await pollSearch(A, image.resultId, 0, rows => rows.some(hit => hit.resultId === imagePeer.resultId),
      'profile lifecycle preserves unrelated image embeddings')
    console.log('OK: scoped erase, retry and reset preserve other profiles, results, original files and owners')
    return
  }

  const { makeWorker, runJob, upload, disableAutomation, putPolicy } = ctx
  const aw = await makeWorker(A, a.task, 'v1')
  const sw = await makeWorker(A, s.task, 's')
  const xw = await makeWorker(A, x.task, 'x')
  const bw = await makeWorker(B, a.task, 'v1')
  await putPolicy(A, true, true)
  await putPolicy(B, false, true)
  for (const token of [A, B]) await until(async () => pp('/policy', {
    enabled: true, revision: (await pp('/status', undefined, 200, token)).revision,
  }, [200, 409], token, 'PUT'), 'enable People for owner')

  const setDefault = async (profile, before, expected = 200) => ai('/policy', A, {
    policyVersion: before.policyVersion, consent: true, faceConsent: true, videoFaceConsent: false,
    tasks: before.tasks.map(row => row.task === a.task ? { task: a.task, enabled: true, profileId: profile.id } : row),
  }, expected, 'PUT')
  const initial = await ai('/policy', A)
  await setDefault(a, initial)
  const aDefault = await ai('/policy', A)
  const files = []
  const aResults = []
  // Distinct file IDs with identical bytes still count as two files in People.
  for (let n = 1; n <= 2; n++) {
    files.push(await upload(A, fileName(n), 41))
    aResults.push(await runJob(A, aw, fileName(n), weak(512), 200, true))
  }
  files.push(await upload(A, fileName(3), 43))
  await setDefault(s, aDefault)
  await setDefault(a, aDefault, 409)
  const sDefault = await ai('/policy', A)
  assert.ok(sDefault.policyVersion > aDefault.policyVersion && sDefault.tasks.find(row => row.task === s.task).profileId === s.id)
  files.push(await upload(A, fileName(4), 44))
  assert.equal(new Set(files).size, 4)
  aResults.push(await runJob(A, aw, fileName(3), weak(512), 200, true))
  const s4 = await runJob(A, sw, fileName(4), weak(512), 200, true)
  await setDefault(a, sDefault)
  assert.ok((await ai('/policy', A)).tasks.find(row => row.task === a.task).profileId === a.id)
  await upload(A, fileName(5), 45)
  const empty = await runJob(A, aw, fileName(5), faceResult([]), 200, true)
  await search(A, empty, 0, 10, 404)
  await disableAutomation()
  const s3 = await runJob(A, sw, fileName(3), weak(512))
  const x4 = await runJob(A, xw, fileName(4), weak(256))
  const bFiles = [await upload(B, fileName(1), 51), await upload(B, fileName(2), 52)]
  const b1 = await runJob(B, bw, fileName(1), weak(512))
  const b2 = await runJob(B, bw, fileName(2), weak(512))
  const aMatches = await pollStrong(aResults[0], aResults.slice(1), 'A profile exact strong matches')
  assert.ok(aMatches.every(hit => ![s3, s4, b1, b2].includes(hit.resultId)), 'A excludes S and B even at cosine 1')
  await pollStrong(s3, [s4], 'S profile exact strong matches')
  await pollStrong(x4, [], 'analysis-only X indexed in its own space')
  await search(A, b1, 0, 10, 404)
  const raw = await ownerIndex()
  assert.ok(raw.collectionsByResult.get(aResults[0]) && raw.collectionsByResult.get(s3) &&
    raw.collectionsByResult.get(aResults[0]) !== raw.collectionsByResult.get(s3), 'same-dimension faces must use separate collections')

  const act = (action, token = A, expected = [200, 409]) => {
    const send = async () => pp('/actions', { action, revision: (await pp('/status', undefined, 200, token)).revision }, expected, token)
    return Array.isArray(expected) ? until(send, `People ${action.type}`) : send()
  }
  async function observations(profile, expectedFiles, token = A) {
    return until(async () => {
      const { items } = await pp(`/faces?view=unassigned&profileId=${profile.id}&limit=100`, undefined, 200, token)
      const rows = items.filter(row => expectedFiles.includes(row.fileId))
      return rows.length === expectedFiles.length && rows.every(row => row.profileId === profile.id) && rows
    }, 'unassigned observations in exactly one profile')
  }
  const aFaces = await observations(a, files.slice(0, 3))
  const sFaces = await observations(s, files.slice(2))
  const foreignFaces = await observations(a, bFiles, B)
  await act({ type: 'create', ids: aFaces.map(row => row.id), name })
  await act({ type: 'create', ids: sFaces.map(row => row.id), name })
  await act({ type: 'create', ids: foreignFaces.map(row => row.id), name }, B)
  const separate = await pp('/people/search?mode=unified', { q: name })
  assert.equal(separate.total, 2, 'identical names never auto-link even at cosine 1')
  const [ac, sc] = await Promise.all([a, s].map(async profile => {
    const { items } = await pp(`/people/search?mode=byProfile&profileId=${profile.id}`, { q: name })
    return items.find(card => card.name === name)
  }))
  assert.ok(ac?.kind === 'cluster' && sc?.kind === 'cluster' && ac.id !== sc.id && ac.identityId !== sc.identityId)
  assert.equal(ac.photoCount, 3)
  assert.equal(sc.photoCount, 2)
  assert.equal((await byProfile(x)).length, 0, 'analysis-only X never creates People groups')
  const foreign = await identity(B)
  const foreignCluster = foreign.clusterIds[0]
  const peopleStatus = (token = A) => pp('/status', undefined, 200, token)
  async function expectPreview(conflict, sourceIdentity) {
    await until(async () => {
      const before = await peopleStatus()
      const input = { revision: before.revision, clusterId: sc.id, identityId: ac.identityId }
      const preview = await pp('/link-preview', input, [200, 409])
      if (!preview) return false
      assert.deepEqual(preview, {
        revision: before.revision, sourceFiles: 2, targetFiles: 3, overlap: 1, uniqueFiles: 4, conflict,
      })
      const [after, page] = await Promise.all([
        peopleStatus(), pp(`/faces?view=person&personId=${sc.id}&revision=${before.revision}`, undefined, [200, 409]),
      ])
      if (after.revision !== before.revision || !page) return false
      assert.deepEqual(after.history, before.history, 'link preview does not add history')
      const source = page.person
      assert.ok(source?.id === sc.id && source.identityId === sourceIdentity && source.photoCount === 2, 'link preview preserves the source cluster')
      return true
    }, conflict ? 'preview conflicting link without mutation' : 'preview eligible link without mutation')
  }
  const detached = async (token, offset = 0) => until(async () => {
    const { revision } = await peopleStatus(token)
    const page = await pp('/detached/search', { q: name, offset, limit: 1, revision }, [200, 409], token)
    if (!page) return false
    assert.equal(page.revision, revision)
    return page
  }, 'search detached identities at current revision')
  const rejectDetachedDelete = (token, identityId, expected) => until(async () => {
    const { revision } = await peopleStatus(token)
    await pp('/detached/delete', { identityId, revision }, expected, token)
    return expected !== 409 || (await peopleStatus(token)).revision === revision
  }, 'reject deletion of a linked or foreign identity')
  const deleteDetached = identityId => until(async () => {
    const { revision } = await peopleStatus()
    const result = await pp('/detached/delete', { identityId, revision }, [200, 409])
    if (!result) return false
    assert.deepEqual(result, { revision: revision + 1 })
    return true
  }, 'delete detached identity at current revision')
  await act({ type: 'merge', personId: ac.id, sourceId: sc.id }, A, 409)
  await act({ type: 'link', clusterId: foreignCluster, identityId: ac.identityId }, A, 404)
  await act({ type: 'link', clusterId: sc.id, identityId: foreign.id }, A, 404)
  await pp('/link-preview', { revision: (await peopleStatus()).revision - 1,
    clusterId: sc.id, identityId: ac.identityId }, 409)
  await expectPreview(true, sc.identityId)
  await act({ type: 'link', clusterId: sc.id, identityId: ac.identityId }, A, 409)
  assert.equal((await detached(A)).total, 0, 'attached identities are not listed as detached')
  await rejectDetachedDelete(A, sc.identityId, 409)
  await act({ type: 'unlink', clusterId: sc.id })
  await act({ type: 'unlink', clusterId: foreignCluster }, B)
  const [detachedA, detachedB] = await Promise.all([detached(A), detached(B)])
  assert.equal(detachedA.total, 1)
  assert.equal(detachedB.total, 1)
  assert.deepEqual(detachedA.items, [{ id: sc.identityId, name, hidden: false }])
  assert.deepEqual(detachedB.items, [{ id: foreign.id, name, hidden: false }])
  const beyond = await detached(A, 1)
  assert.equal(beyond.total, 1, 'detached search counts matches before paging')
  assert.deepEqual(beyond.items, [])
  await rejectDetachedDelete(B, sc.identityId, 404)
  await rejectDetachedDelete(A, foreign.id, 404)
  await deleteDetached(sc.identityId)
  assert.equal((await detached(A)).total, 0, 'deleted identity no longer appears')
  assert.deepEqual((await detached(B)).items, detachedB.items, 'deletion cannot affect another owner')
  await act({ type: 'link', clusterId: foreignCluster, identityId: foreign.id }, B)
  assert.equal((await detached(B)).total, 0, 'linking a detached identity removes it from detached search')
  await expectPreview(false, null)
  await act({ type: 'link', clusterId: sc.id, identityId: ac.identityId })
  const linked = await identity()
  assert.ok(linked.id === ac.identityId && linked.photoCount === 4)
  assert.deepEqual(linked.profileIds, [a.id, s.id].sort())
  assert.deepEqual(linked.clusterIds, [ac.id, sc.id].sort())
  const details = `/faces?view=identity&personId=${linked.id}`
  const pages = []
  for (let offset = 0; offset < 4; offset++) {
    const page = await pp(`${details}&limit=1&offset=${offset}`)
    assert.equal(page.total, 4)
    assert.equal(new Set(page.items.map(item => item.fileId)).size, 1, 'pagination is by file, not by observation')
    pages.push(...page.items)
  }
  assert.equal(new Set(pages.map(row => row.fileId)).size, 4)
  assert.deepEqual(pages.filter(row => row.fileId === files[2]).map(row => row.profileId).sort(), [a.id, s.id].sort())
  for (const card of [ac, sc]) {
    const detail = await pp(`/faces?view=person&personId=${card.id}`)
    assert.equal(detail.total, card.photoCount, 'link preserves each model album')
    assert.ok(detail.items.every(row => row.profileId === card.profileIds[0] && row.personId === card.id))
  }
  assert.equal((await call('/files/batch', A, { fileIds: [files[2]] }, 200, undefined, 'DELETE')).deleted, 1)
  assert.equal((await identity()).photoCount, 3, 'trash excludes both observations of the overlapping file')
  assert.equal((await call('/files/batch/restore', A, { fileIds: [files[2]] })).restored, 1)
  await until(async () => (await identity()).photoCount === 4, 'restore restores both eligible observations exactly once')
  await act({ type: 'unlink', clusterId: sc.id })
  assert.equal((await identity()).photoCount, 3, 'unlink leaves A identity intact')
  const unlinked = (await pp(`/faces?view=person&personId=${sc.id}`)).person
  assert.ok(unlinked?.id === sc.id && unlinked.identityId === null && unlinked.photoCount === 2)
  await expectPreview(false, null)
  await act({ type: 'link', clusterId: sc.id, identityId: linked.id })
  await ai(`/workers/${aw.workerId}`, A, { status: 'revoked' }, 200, 'PATCH')
  const active = await status(a)
  const archived = await ai(path(a), A, { scopeEpoch: active.scopeEpoch, disposition: 'archived', retainIndex: true }, 200, 'PUT')
  assert.equal((await identity()).photoCount, 4, 'archive and worker removal preserve the linked identity')
  assert.equal((await pp('/status')).scopes.find(scope => scope.profileId === a.id)?.workerAvailable, false)
  await pollStrong(aResults[0], aResults.slice(1), 'historical search does not require a worker')
  const released = await ai(path(a), A, { scopeEpoch: archived.scopeEpoch, disposition: 'archived', retainIndex: false }, 200, 'PUT')
  await search(A, aResults[0], 0, 10, 404)
  assert.equal((await identity()).photoCount, 4, 'releasing one index is not biometric consent withdrawal')
  await until(async () => !(await ownerIndex()).byResult.has(aResults[0]), 'released index points deleted')
  await ai(path(a), A, { scopeEpoch: released.scopeEpoch, disposition: 'archived', retainIndex: true }, 200, 'PUT')
  await pollStrong(aResults[0], aResults.slice(1), 'historical index rebuilt without inference')
  assert.equal((await identity(B)).photoCount, 2, 'owner isolation survives link/unlink and archive')
  console.log('OK: A/S stay isolated, A→S→A keeps history, link preview matches the album, and detached identities remain owner-private')
}
