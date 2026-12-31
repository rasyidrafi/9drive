INSERT INTO users (id, name, email, password_hash, updated_at) VALUES
  ('owner', 'Owner', 'owner@test.invalid', 'unused', NOW()),
  ('other', 'Other', 'other@test.invalid', 'unused', NOW());

INSERT INTO connected_accounts (id, user_id, provider, provider_account_id, email, scopes, status, updated_at) VALUES
  ('a', 'owner', 's3', 'first', 'first@test.invalid', JSON_ARRAY(), 'connected', NOW()),
  ('b', 'owner', 's3', 'second', 'second@test.invalid', JSON_ARRAY(), 'disconnected', NOW()),
  ('drive', 'owner', 'google_drive', 'drive', 'drive@test.invalid', JSON_ARRAY(), 'connected', NOW());

INSERT INTO s3_storage_configs (id, user_id, connected_account_id, name, bucket, region, access_key_id_encrypted, secret_access_key_encrypted, quota_bytes, updated_at)
VALUES ('cfg-a', 'owner', 'a', 'first', 'first', 'us-east-1', 'unused', 'unused', 250, NOW());

INSERT INTO storage_accounts (id, connected_account_id, total_bytes, used_bytes, available_bytes, updated_at)
VALUES ('quota-a', 'a', 250, 400, -150, NOW());

INSERT INTO files (id, user_id, connected_account_id, provider, provider_file_id, name, mime_type, size_bytes, status, updated_at) VALUES
  ('published', 'owner', 'a', 's3', 'new', 'file', 'image/png', 60, 'active', NOW()),
  ('trash', 'owner', 'a', 's3', 'trash', 'trash', 'image/png', 20, 'deleted', NOW()),
  ('other-file', 'owner', 'b', 's3', 'old', 'file', 'image/png', 9, 'active', NOW()),
  ('drive-file', 'owner', 'drive', 'google_drive', 'a', 'file', 'image/png', 50000, 'active', NOW());

INSERT INTO upload_sessions (id, user_id, target_connected_account_id, status, file_name, mime_type, size_bytes, expected_sha256) VALUES
  ('first-hold', 'owner', 'a', 's3_busy', 'file', 'image/png', 7, REPEAT('a', 64)),
  ('second-hold', 'owner', 'a', 's3_multipart', 'file', 'image/png', 9, REPEAT('b', 64)),
  ('completed', 'owner', 'a', 'completed', 'file', 'image/png', 60, REPEAT('c', 64)),
  ('failed', 'owner', 'a', 'failed', 'file', 'image/png', 900, REPEAT('d', 64));

INSERT INTO compression_objects (id, accountId, userId, jobId, objectId, state, bytes, updatedAt) VALUES
  ('journal-new', 'a', 'owner', 'job', 'new', 'promote', 60, NOW()),
  ('journal-old', 'a', 'owner', 'job', 'old', 'retained', 100, NOW()),
  ('journal-delete', 'a', 'owner', 'job', 'discard', 'discard', 10, NOW());

INSERT INTO private_artifacts (id, account_id, user_id, file_id, object_key, digest, bytes) VALUES
  ('artifact', 'a', 'owner', 'published', '.9drive-private/a', REPEAT('a', 64), 11),
  ('other-artifact', 'b', 'owner', 'other-file', '.9drive-private/b', REPEAT('b', 64), 3);

INSERT INTO archive_jobs (id, accountId, userId, sources, totalBytes, outputBytes, expiresAt) VALUES
  ('archive', 'a', 'owner', JSON_ARRAY(), 10, 16, NOW()),
  ('queued', 'a', 'owner', JSON_ARRAY(), 10, NULL, NOW()),
  ('other-archive', 'b', 'owner', JSON_ARRAY(), 1, 2, NOW()),
  ('foreign-archive', 'a', 'other', JSON_ARRAY(), 100, 200, NOW());
