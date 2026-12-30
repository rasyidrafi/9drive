-- Contract step: retire writers before applying. Never orphan an artifact or a live lease.
CREATE TEMPORARY TABLE media_retirement_guard (id INT PRIMARY KEY);
INSERT INTO media_retirement_guard VALUES (1);
INSERT INTO media_retirement_guard SELECT 1 WHERE EXISTS (
  SELECT 1 FROM media_recovery_jobs WHERE artifact_key IS NOT NULL OR status = 'LEASED'
) OR EXISTS (
  SELECT 1 FROM private_artifacts WHERE object_key LIKE '.9drive-private/recovery-v1/%'
);
DROP TEMPORARY TABLE media_retirement_guard;
DROP TABLE media_recovery_jobs;
