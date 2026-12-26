ALTER TABLE `files`
    ADD COLUMN `original_sha256` CHAR(64) NULL,
    ADD COLUMN `original_size_bytes` BIGINT NULL,
    ADD COLUMN `content_sha256` CHAR(64) NULL,
    ADD COLUMN `pending_sha256` CHAR(64) NULL,
    ADD COLUMN `visual_hash` CHAR(16) NULL,
    ADD COLUMN `verify_after` DATETIME(3) NULL,
    ADD INDEX `files_user_id_original_sha256_idx` (`user_id`, `original_sha256`),
    ADD INDEX `files_user_id_content_sha256_idx` (`user_id`, `content_sha256`),
    ADD INDEX `files_user_id_pending_sha256_idx` (`user_id`, `pending_sha256`),
    ADD INDEX `files_user_id_visual_hash_idx` (`user_id`, `visual_hash`),
    ADD INDEX `files_status_content_sha256_verify_after_idx` (`status`, `content_sha256`, `verify_after`);

ALTER TABLE `upload_sessions`
    ADD COLUMN `expected_sha256` CHAR(64) NOT NULL,
    ADD INDEX `upload_sessions_user_id_expected_sha256_idx` (`user_id`, `expected_sha256`);
