-- Versioned classification taxonomy (master label data). Historical versions are
-- immutable once written: jobs pin the version they were claimed under, so a new
-- version never reinterprets stored results. Seeded idempotently by the API on
-- AI mount (see src/modules/ai/taxonomy/seed.ts), not by this migration.
CREATE TABLE `ai_label_taxonomies` (
    `version` INTEGER NOT NULL,
    `document` JSON NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`version`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- Every job carries the taxonomy version pinned at creation time. Non-classification
-- jobs record the current version too (unused); classification completions are
-- validated against exactly this version.
ALTER TABLE `ai_jobs` ADD COLUMN `taxonomy_version` INTEGER NOT NULL DEFAULT 1;
