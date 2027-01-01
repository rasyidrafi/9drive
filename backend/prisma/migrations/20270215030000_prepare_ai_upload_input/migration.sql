CREATE TABLE `ai_input_preparations` (
  `id` CHAR(36) NOT NULL,
  `user_id` CHAR(36) NOT NULL,
  `file_id` CHAR(36) NOT NULL,
  `source_version` CHAR(64) NOT NULL,
  `variant` VARCHAR(32) NOT NULL,
  `status` VARCHAR(16) NOT NULL DEFAULT 'pending',
  `attempt` INTEGER NOT NULL DEFAULT 0,
  `available_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `lease_id` CHAR(36) NULL,
  `processing_job_id` CHAR(36) NULL,
  `source_proof` CHAR(64) NULL,
  `frames` JSON NULL,
  `updated_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `ai_input_preparation_identity` (`user_id`, `file_id`, `source_version`, `variant`),
  INDEX `ai_input_preparation_queue_idx` (`status`, `available_at`, `id`),
  INDEX `ai_input_preparation_sweep_idx` (`updated_at`, `id`),
  INDEX `ai_input_preparation_ready_idx` (`user_id`, `variant`, `status`),
  CONSTRAINT `ai_input_preparation_file_fkey` FOREIGN KEY (`user_id`, `file_id`)
    REFERENCES `files` (`user_id`, `id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `ai_jobs`
  ADD COLUMN `input_preparation_id` CHAR(36) NULL,
  ADD INDEX `ai_job_input_preparation_idx` (`input_preparation_id`, `status`),
  ADD CONSTRAINT `ai_job_input_preparation_fkey` FOREIGN KEY (`input_preparation_id`)
    REFERENCES `ai_input_preparations` (`id`) ON DELETE SET NULL ON UPDATE CASCADE;
