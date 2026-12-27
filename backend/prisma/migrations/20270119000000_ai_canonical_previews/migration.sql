CREATE TABLE `ai_canonical_previews` (
  `id` CHAR(36) NOT NULL,
  `user_id` CHAR(36) NOT NULL,
  `file_id` CHAR(36) NOT NULL,
  `source_version` CHAR(64) NOT NULL,
  `digest` CHAR(64) NOT NULL,
  `bytes` MEDIUMBLOB NOT NULL,
  `size_bytes` INTEGER NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `expires_at` DATETIME(3) NOT NULL,
  UNIQUE INDEX `ai_canonical_preview_key` (`user_id`, `file_id`, `source_version`, `digest`),
  INDEX `ai_canonical_preview_quota_idx` (`user_id`, `created_at`, `id`),
  INDEX `ai_canonical_previews_file_id_idx` (`file_id`),
  INDEX `ai_canonical_previews_expires_at_idx` (`expires_at`),
  PRIMARY KEY (`id`),
  CONSTRAINT `ai_canonical_previews_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `ai_canonical_previews_file_id_fkey` FOREIGN KEY (`file_id`) REFERENCES `files` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
