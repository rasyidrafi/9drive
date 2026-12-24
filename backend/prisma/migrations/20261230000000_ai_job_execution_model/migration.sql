-- Concrete grant bound at claim time. model_id/model_revision remain the
-- immutable queue/deduplication key; these stay NULL until a job is first
-- claimed (and for rows leased before this migration).
ALTER TABLE `ai_jobs`
    ADD COLUMN `execution_model_id` VARCHAR(96) COLLATE utf8mb4_bin NULL,
    ADD COLUMN `execution_model_revision` VARCHAR(96) COLLATE utf8mb4_bin NULL,
    ADD INDEX `ai_job_task_claim_idx` (`user_id`, `task`, `status`, `priority`, `available_at`, `id`);
