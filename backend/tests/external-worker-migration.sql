-- Only loaded into the previous schema of the disposable local migration harness.
SET @now = UTC_TIMESTAMP(3), @version = REPEAT('c', 64), @source = REPEAT('a', 64);
INSERT INTO users (id, name, email, password_hash, updated_at)
VALUES ('owner', 'fixture', 'fixture@example.test', 'unused', @now),
       ('other', 'second', 'second@example.test', 'unused', @now);
INSERT INTO connected_accounts (id, user_id, provider, provider_account_id, email, scopes, updated_at)
VALUES ('account', 'owner', 's3', 'fixture', 'fixture@example.test', JSON_ARRAY(), @now);
INSERT INTO files (id, user_id, connected_account_id, provider, provider_file_id, name, mime_type, size_bytes,
                   thumbnailOverrideVersion, thumbnailOverrideSource, content_sha256, updated_at)
VALUES ('file', 'owner', 'account', 's3', 'original', 'fixture.mp4', 'video/mp4', 15, @version, @source, @source, @now);
INSERT INTO thumbnail_overrides (fileId, version, thumbnail, poster, timestampMs, updatedAt)
VALUES ('file', @version, X'0102', X'0102', 1234, @now);
INSERT INTO media_jobs (id, fileId, userId, task, sourceVersion, status, outputKey, outputBytes, updatedAt)
VALUES ('thumb', 'file', 'owner', 'video.thumbnail', @source, 'completed', 'cache.jpg', 2, @now);
INSERT INTO compression_jobs (id, fileId, userId, task, sourceVersion, status, mode, mimeType, originalBytes, updatedAt)
VALUES ('compress', 'file', 'owner', 'video.compress', @source, 'review', 'review', 'video/mp4', 15, @now);
INSERT INTO ai_canonical_previews (id, user_id, file_id, source_version, digest, bytes, size_bytes, expires_at)
VALUES ('preview', 'owner', 'file', @source, @version, X'0102', 2, @now);
INSERT INTO workers (id, user_id, name, grants, managed_key, credential_hash, status, updated_at)
VALUES ('external', 'owner', 'trusted', JSON_ARRAY(), NULL, @source, 'active', @now),
       ('managed', 'owner', 'managed', JSON_ARRAY(), 'managed', @version, 'active', @now);
INSERT INTO media_policies (userId, imageRouting, videoRouting)
VALUES ('owner', 'worker:external', 'worker:builtin'), ('other', 'hybrid', 'worker:00000000-0000-4000-8000-000000000002');
INSERT INTO worker_policies (userId, routing)
VALUES ('owner', '{"video.rendition":{"mode":"specific","workerId":"external"},"image.rendition":{"mode":"specific","workerId":"builtin"},"image.preview":{"mode":"external-only"}}'),
       ('other', 'bad-data');
INSERT INTO compression_policies (userId, routing)
VALUES ('owner', '{"video.compress":{"mode":"specific","workerId":"external"},"image.compress":{"mode":"hybrid"}}'),
       ('other', NULL);
INSERT INTO media_recovery_jobs (id, user_id, file_id, source_version, source_sha256, source_bytes, policy_version,
  status, outcome, artifact_key, output_mime, output_bytes, output_digest, attempt, completed_at, updated_at, coverage_summary)
VALUES ('repaired', 'owner', 'file', @source, @source, 15, 1, 'READY', 'REPAIRED', @version, 'video/mp4', 12, @version, 3, @now, @now, NULL),
       ('partial', 'owner', 'file', @version, @source, 15, 1, 'READY', 'PARTIAL', @source, 'image/gif', 11, @version, 2, @now, @now, JSON_OBJECT('frames', 3)),
       ('normal', 'owner', 'file', REPEAT('d', 64), NULL, 15, 1, 'READY', 'NORMAL', @source, 'image/gif', 12, @version, 1, @now, @now, NULL);
