-- MySQL 8. Run with SELECT-only credentials against an isolated copy.
-- Count work, never relabel prior results or carry over authorization.
START TRANSACTION READ ONLY;
WITH retired AS (
  SELECT id FROM ai_profiles
  WHERE task = 'face.analysis' AND (
    (model_id = 'nine-drive/yunet-edgeface-s-gamma' AND model_revision <> 'yunet23mar-edgeface-s-gamma-v2')
    OR spec ->> '$.sampling' = 'face-diversity-v1'
    OR spec ->> '$.releaseLock' = 'edgeface-release-v1'
  )
), prior_jobs AS (
  SELECT user_id, file_id, status FROM ai_jobs WHERE profile_id IN (SELECT id FROM retired)
), inventory AS (
  SELECT DISTINCT j.user_id, j.file_id,
    CASE
      WHEN f.id IS NULL OR f.status <> 'active' OR f.deleted_at IS NOT NULL THEN 'unavailable'
      WHEN u.status <> 'active' OR u.role <> 'admin' THEN 'inactive_owner'
      WHEN current_job.id IS NOT NULL THEN 'existing_v2_job'
      WHEN LOWER(f.mime_type) LIKE 'image/%' THEN 'image_requires_consent'
      WHEN LOWER(f.mime_type) IN ('video/mp4', 'video/quicktime', 'video/webm') THEN 'video_requires_opt_in'
      ELSE 'unsupported'
    END AS action
  FROM prior_jobs j
  JOIN users u ON u.id = j.user_id
  LEFT JOIN files f ON f.user_id = j.user_id AND f.id = j.file_id
  LEFT JOIN ai_jobs current_job ON current_job.user_id = j.user_id AND current_job.file_id = j.file_id
    AND current_job.task = 'face.analysis' AND current_job.model_id = 'nine-drive/yunet-edgeface-s-gamma'
    AND current_job.model_revision = 'yunet23mar-edgeface-s-gamma-v2'
)
SELECT action AS category, COUNT(*) AS total FROM inventory GROUP BY action
UNION ALL SELECT 'retired_profiles', COUNT(*) FROM retired
UNION ALL SELECT 'blocking_profiles', COUNT(*) FROM retired p WHERE
  EXISTS (SELECT 1 FROM ai_owner_profiles x WHERE x.profile_id = p.id)
  OR EXISTS (SELECT 1 FROM ai_automation_grants x WHERE x.profile_id = p.id)
  OR EXISTS (SELECT 1 FROM ai_jobs x WHERE x.profile_id = p.id)
  OR EXISTS (SELECT 1 FROM ai_results x WHERE x.profile_id = p.id)
UNION ALL SELECT 'owner_scopes', COUNT(*) FROM ai_owner_profiles WHERE profile_id IN (SELECT id FROM retired)
UNION ALL SELECT 'pending_jobs', COUNT(*) FROM prior_jobs WHERE status IN ('leased', 'queued')
UNION ALL SELECT 'results_to_recompute', COUNT(*) FROM ai_results WHERE profile_id IN (SELECT id FROM retired)
UNION ALL SELECT 'index_entries', COUNT(*) FROM ai_vector_entries WHERE profile_id IN (SELECT id FROM retired)
UNION ALL SELECT 'automation_grants', COUNT(*) FROM ai_automation_grants WHERE profile_id IN (SELECT id FROM retired)
UNION ALL SELECT 'linked_clusters', COUNT(*) FROM ai_clusters WHERE profile_id IN (SELECT id FROM retired) AND identity_id IS NOT NULL
UNION ALL SELECT 'manual_faces', COUNT(*) FROM ai_people_faces WHERE profile_id IN (SELECT id FROM retired)
  AND (confirmed OR ignored OR skipped)
UNION ALL SELECT 'rejections', COUNT(*) FROM ai_people_rejections WHERE profile_id IN (SELECT id FROM retired);
ROLLBACK;
