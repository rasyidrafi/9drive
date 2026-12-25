ALTER TABLE `files`
    ADD COLUMN `local_placement` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `provider_missing` BOOLEAN NOT NULL DEFAULT false;

-- Old rows do not distinguish discovery from an explicit move (including to
-- root), or provider absence from user trash. Preserve their current state.
UPDATE `files` SET `local_placement` = true WHERE `provider` = 'google_drive';
