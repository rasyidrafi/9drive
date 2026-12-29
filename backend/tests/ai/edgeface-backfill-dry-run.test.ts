import { Database } from 'bun:sqlite'
import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('retired EdgeFace inventory counts each source once and does not write or assume consent', () => {
  const sql = readFileSync(new URL('../../scripts/edgeface-backfill-dry-run.sql', import.meta.url), 'utf8')
  const query = sql.split('START TRANSACTION READ ONLY;')[1].split('ROLLBACK;')[0].trim()
  const db = new Database(':memory:')
  try {
    db.exec(`
      CREATE TABLE ai_profiles(id, task, model_id, model_revision, spec);
      CREATE TABLE users(id, status, role);
      CREATE TABLE files(id, user_id, mime_type, status, deleted_at);
      CREATE TABLE ai_jobs(id, user_id, file_id, status, profile_id, task, model_id, model_revision);
      CREATE TABLE ai_clusters(profile_id, identity_id);
      CREATE TABLE ai_people_faces(profile_id, confirmed, ignored, skipped);
      CREATE TABLE ai_people_rejections(profile_id);
      CREATE TABLE ai_owner_profiles(profile_id);
      CREATE TABLE ai_automation_grants(profile_id);
      CREATE TABLE ai_results(profile_id);
      CREATE TABLE ai_vector_entries(profile_id);
      INSERT INTO users VALUES ('owner', 'active', 'admin');
      INSERT INTO ai_profiles VALUES ('old', 'face.analysis', 'nine-drive/yunet-edgeface-s-gamma', 'retired', '{}'),
        ('external', 'face.analysis', 'third-party/model', 'external', '{"sampling":"face-diversity-v1"}'),
        ('new', 'face.analysis', 'nine-drive/yunet-edgeface-s-gamma', 'yunet23mar-edgeface-s-gamma-v2', '{}');
      INSERT INTO files VALUES (1, 'owner', 'image/webp', 'active', NULL), (2, 'owner', 'video/mp4', 'active', NULL),
        (3, 'owner', 'image/png', 'active', 1), (4, 'owner', 'image/gif', 'active', NULL);
      INSERT INTO ai_jobs SELECT files.id, user_id, files.id, 'queued', p.id, p.task, p.model_id, p.model_revision
        FROM files CROSS JOIN ai_profiles p WHERE p.id = 'old' OR (p.id = 'new' AND files.id = 4);
      INSERT INTO ai_people_faces VALUES ('old', 1, 0, 0), ('new', 1, 0, 0);
      PRAGMA query_only = ON;
    `)
    const counts = Object.fromEntries(db.query(query).values())
    assert.equal(counts.retired_profiles, 2)
    assert.equal(counts.blocking_profiles, 1)
    assert.equal(counts.image_requires_consent, 1)
    assert.equal(counts.video_requires_opt_in, 1)
    assert.equal(counts.existing_v2_job, 1)
    assert.equal(counts.unavailable, 1)
    assert.equal(counts.manual_faces, 1)
    assert.equal(counts.pending_jobs, 4)
  } finally {
    db.close()
  }
})
