-- Reserve the new file/task deduplication key even for jobs created before
-- this upgrade. Keep every historical row, result, lease and tombstone. If
-- several models ran for one file/task, only one row needs the empty key.
UPDATE `ai_jobs` AS j
JOIN (
    SELECT `id`, `model_id`, `model_revision`,
           ROW_NUMBER() OVER (PARTITION BY `file_id`, `task` ORDER BY `model_id`, `model_revision`) AS position_in_pool
    FROM `ai_jobs`
    WHERE `task` IN ('image.ocr', 'image.caption', 'image.classification', 'image.object_detection')
) AS representative ON representative.id = j.id
SET j.execution_model_id = IF(j.attempt > 0, COALESCE(j.execution_model_id, representative.model_id), NULL),
    j.execution_model_revision = IF(j.attempt > 0, COALESCE(j.execution_model_revision, representative.model_revision), NULL),
    j.model_id = '',
    j.model_revision = ''
WHERE representative.position_in_pool = 1 AND representative.model_id <> '';
