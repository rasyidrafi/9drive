-- Retired descriptors and their source data stay immutable for review.
ALTER TABLE `ai_profiles` ADD COLUMN `retired_at` DATETIME(3) NULL;
