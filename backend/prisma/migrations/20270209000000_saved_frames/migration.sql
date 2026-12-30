CREATE TABLE `saved_frames` (
  `fileId` CHAR(36) NOT NULL,
  `sourceVersion` CHAR(64) NOT NULL,
  `timestampMs` DOUBLE NOT NULL,
  `version` CHAR(64) NOT NULL,
  `thumbnailReceipt` JSON NOT NULL,
  `posterReceipt` JSON NOT NULL,
  PRIMARY KEY (`fileId`, `sourceVersion`, `timestampMs`),
  CONSTRAINT `saved_frames_fileId_fkey` FOREIGN KEY (`fileId`) REFERENCES `files`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

INSERT INTO saved_frames (fileId, sourceVersion, timestampMs, version, thumbnailReceipt, posterReceipt)
SELECT t.fileId, f.thumbnailOverrideSource, t.timestampMs, t.version, t.thumbnailReceipt, t.posterReceipt
FROM thumbnail_overrides t JOIN files f ON f.id = t.fileId
WHERE f.thumbnailOverrideVersion = t.version AND f.thumbnailOverrideSource IS NOT NULL
  AND t.timestampMs IS NOT NULL AND t.thumbnailReceipt IS NOT NULL AND t.posterReceipt IS NOT NULL;

CREATE TABLE `ai_frame_crops` (
  `user_id` CHAR(36) NOT NULL,
  `profile_id` CHAR(64) COLLATE utf8mb4_0900_bin NOT NULL,
  `face_id` CHAR(64) NOT NULL,
  `identity` CHAR(64) NOT NULL,
  `object_key` VARCHAR(512) NOT NULL,
  `size_bytes` INTEGER NOT NULL,
  `digest` CHAR(64) NOT NULL,
  PRIMARY KEY (`user_id`, `profile_id`, `face_id`, `identity`),
  CONSTRAINT `ai_frame_crops_user_id_profile_id_face_id_fkey` FOREIGN KEY (`user_id`, `profile_id`, `face_id`)
    REFERENCES `ai_people_faces` (`user_id`, `profile_id`, `id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `processing_jobs`
  ADD COLUMN `sourceFileId` CHAR(36) NULL,
  ADD COLUMN `sourceVersion` CHAR(64) NULL,
  ADD INDEX `processing_jobs_sourceFileId_status_idx` (`sourceFileId`, `status`);
