ALTER TABLE `files`
    DROP INDEX `files_user_id_visual_hash_idx`,
    DROP COLUMN `visual_hash`;
