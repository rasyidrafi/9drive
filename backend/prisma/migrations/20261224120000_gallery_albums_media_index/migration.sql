-- AlterTable
ALTER TABLE `files`
  ADD COLUMN `starred` BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN `captured_at` DATETIME(3) NULL,
  ADD COLUMN `gallery_at` DATETIME(3) NULL,
  ADD COLUMN `media_indexed_at` DATETIME(3) NULL;

-- Backfill gallery sort key from existing rows' creation time, then make it NOT NULL.
UPDATE `files` SET `gallery_at` = `created_at`;

-- AlterTable
ALTER TABLE `files` MODIFY `gallery_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3);

CREATE INDEX `files_user_id_status_gallery_at_id_idx` ON `files`(`user_id`, `status`, `gallery_at`, `id`);
CREATE INDEX `files_user_id_status_starred_idx` ON `files`(`user_id`, `status`, `starred`);

CREATE TABLE `albums` (
  `id` VARCHAR(191) NOT NULL,
  `user_id` CHAR(36) NOT NULL,
  `name` VARCHAR(255) NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL,

  INDEX `albums_user_id_idx`(`user_id`),
  INDEX `albums_user_id_created_at_idx`(`user_id`, `created_at`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `album_files` (
  `album_id` VARCHAR(191) NOT NULL,
  `file_id` CHAR(36) NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  INDEX `album_files_file_id_idx`(`file_id`),
  INDEX `album_files_album_id_created_at_idx`(`album_id`, `created_at`),
  PRIMARY KEY (`album_id`, `file_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `albums` ADD CONSTRAINT `albums_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `album_files` ADD CONSTRAINT `album_files_album_id_fkey` FOREIGN KEY (`album_id`) REFERENCES `albums`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `album_files` ADD CONSTRAINT `album_files_file_id_fkey` FOREIGN KEY (`file_id`) REFERENCES `files`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
