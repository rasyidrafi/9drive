-- Quiesce API writers while applying this migration: MySQL DDL implicitly commits.
-- Older API releases can write after migration; they do not need to know about the ledger.
CREATE TABLE `s3_managed_quotas` (
  `account_id` CHAR(36) NOT NULL,
  `bytes` DECIMAL(30,0) NOT NULL DEFAULT 0,
  PRIMARY KEY (`account_id`),
  CONSTRAINT `s3_managed_quotas_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `connected_accounts` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `s3_managed_objects` (
  `account_id` CHAR(36) NOT NULL,
  `object_id` VARCHAR(191) NOT NULL,
  `file_count` BIGINT NOT NULL,
  `journal_bytes` BIGINT NULL,
  PRIMARY KEY (`account_id`, `object_id`),
  CONSTRAINT `s3_managed_objects_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `s3_managed_quotas` (`account_id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

INSERT INTO `s3_managed_quotas` (`account_id`)
SELECT `id` FROM `connected_accounts` WHERE `provider` = 's3';

INSERT INTO `s3_managed_objects` (`account_id`, `object_id`, `file_count`, `journal_bytes`)
SELECT `account_id`, `object_id`, SUM(`file_count`), MAX(`journal_bytes`) FROM (
  SELECT q.`account_id`, f.`provider_file_id` AS `object_id`, COUNT(*) AS `file_count`, NULL AS `journal_bytes`
    FROM `s3_managed_quotas` q JOIN `files` f ON f.`connected_account_id` = q.`account_id`
    GROUP BY q.`account_id`, f.`provider_file_id`
  UNION ALL
  SELECT q.`account_id`, c.`objectId`, 0, c.`bytes`
    FROM `s3_managed_quotas` q JOIN `compression_objects` c ON c.`accountId` = q.`account_id`
) AS objects GROUP BY `account_id`, `object_id`;

UPDATE `s3_managed_quotas` q JOIN (
  SELECT `account_id`, SUM(`bytes`) AS `bytes` FROM (
    SELECT `connected_account_id` AS `account_id`, `size_bytes` AS `bytes` FROM `files`
    UNION ALL
    SELECT `target_connected_account_id`, `size_bytes` FROM `upload_sessions`
      WHERE `status` IN ('s3_busy', 's3_multipart')
    UNION ALL
    SELECT `account_id`, `journal_bytes` FROM `s3_managed_objects`
      WHERE `file_count` = 0 AND `journal_bytes` IS NOT NULL
    UNION ALL
    SELECT `account_id`, `bytes` FROM `private_artifacts`
    UNION ALL
    SELECT j.`accountId`, j.`outputBytes` FROM `archive_jobs` j
      JOIN `connected_accounts` a ON a.`id` = j.`accountId` AND a.`user_id` = j.`userId`
      WHERE j.`outputBytes` IS NOT NULL
  ) AS managed GROUP BY `account_id`
) AS sums ON sums.`account_id` = q.`account_id` SET q.`bytes` = sums.`bytes`;

CREATE TRIGGER `s3_managed_quota_connect` AFTER INSERT ON `connected_accounts` FOR EACH ROW
INSERT INTO `s3_managed_quotas` (`account_id`) SELECT NEW.`id` WHERE NEW.`provider` = 's3';

-- The account row serializes deltas, including the case where an object has no
-- tracking row yet. Nothing checks a provider listing, another file or a journal
-- row at write time. Locking reads use the current state even in REPEATABLE READ.
CREATE PROCEDURE `adjust_s3_managed_object` (
  IN p_account CHAR(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci,
  IN p_object VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci, IN p_ref_delta INT,
  IN p_file_bytes DECIMAL(30,0), IN p_change_journal BOOLEAN, IN p_journal_bytes BIGINT
)
apply_delta: BEGIN
  DECLARE locked_bytes DECIMAL(30,0);
  DECLARE old_count BIGINT DEFAULT 0;
  DECLARE old_journal BIGINT DEFAULT NULL;
  DECLARE new_count BIGINT;
  DECLARE new_journal BIGINT;
  DECLARE missing BOOLEAN DEFAULT FALSE;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET missing = TRUE;

  SELECT `bytes` INTO locked_bytes FROM `s3_managed_quotas` WHERE `account_id` = p_account FOR UPDATE;
  IF missing THEN LEAVE apply_delta; END IF;

  SELECT `file_count`, `journal_bytes` INTO old_count, old_journal FROM `s3_managed_objects`
    WHERE `account_id` = p_account AND `object_id` = p_object FOR UPDATE;
  SET new_count = old_count + p_ref_delta;
  SET new_journal = IF(p_change_journal, p_journal_bytes, old_journal);
  IF new_count < 0 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'S3 managed quota: missing file reference'; END IF;
  IF new_count = 0 AND new_journal IS NULL THEN
    DELETE FROM `s3_managed_objects` WHERE `account_id` = p_account AND `object_id` = p_object;
  ELSE
    INSERT INTO `s3_managed_objects` (`account_id`, `object_id`, `file_count`, `journal_bytes`)
    VALUES (p_account, p_object, new_count, new_journal)
    ON DUPLICATE KEY UPDATE `file_count` = new_count, `journal_bytes` = new_journal;
  END IF;
  UPDATE `s3_managed_quotas` SET `bytes` = `bytes` + p_file_bytes
    - IF(old_count = 0, COALESCE(old_journal, 0), 0)
    + IF(new_count = 0, COALESCE(new_journal, 0), 0)
    WHERE `account_id` = p_account;
END;

CREATE PROCEDURE `adjust_s3_managed_bytes` (
  IN p_account CHAR(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci, IN p_bytes DECIMAL(30,0)
)
BEGIN
  IF p_account IS NOT NULL AND p_bytes <> 0 THEN
    UPDATE `s3_managed_quotas` SET `bytes` = `bytes` + p_bytes WHERE `account_id` = p_account;
  END IF;
END;

CREATE TRIGGER `s3_managed_file_insert` AFTER INSERT ON `files` FOR EACH ROW
CALL `adjust_s3_managed_object`(NEW.`connected_account_id`, NEW.`provider_file_id`, 1, NEW.`size_bytes`, FALSE, NULL);

CREATE TRIGGER `s3_managed_file_update` AFTER UPDATE ON `files` FOR EACH ROW
BEGIN
  IF OLD.`connected_account_id` = NEW.`connected_account_id` AND OLD.`provider_file_id` = NEW.`provider_file_id` THEN
    CALL `adjust_s3_managed_bytes`(NEW.`connected_account_id`, CAST(NEW.`size_bytes` AS DECIMAL(30,0)) - OLD.`size_bytes`);
  ELSE
    CALL `adjust_s3_managed_object`(OLD.`connected_account_id`, OLD.`provider_file_id`, -1, -OLD.`size_bytes`, FALSE, NULL);
    CALL `adjust_s3_managed_object`(NEW.`connected_account_id`, NEW.`provider_file_id`, 1, NEW.`size_bytes`, FALSE, NULL);
  END IF;
END;

CREATE TRIGGER `s3_managed_file_delete` AFTER DELETE ON `files` FOR EACH ROW
CALL `adjust_s3_managed_object`(OLD.`connected_account_id`, OLD.`provider_file_id`, -1, -OLD.`size_bytes`, FALSE, NULL);

CREATE TRIGGER `s3_managed_compression_insert` AFTER INSERT ON `compression_objects` FOR EACH ROW
CALL `adjust_s3_managed_object`(NEW.`accountId`, NEW.`objectId`, 0, 0, TRUE, NEW.`bytes`);

CREATE TRIGGER `s3_managed_compression_update` AFTER UPDATE ON `compression_objects` FOR EACH ROW
BEGIN
  IF OLD.`accountId` <> NEW.`accountId` OR OLD.`objectId` <> NEW.`objectId` THEN
    CALL `adjust_s3_managed_object`(OLD.`accountId`, OLD.`objectId`, 0, 0, TRUE, NULL);
    CALL `adjust_s3_managed_object`(NEW.`accountId`, NEW.`objectId`, 0, 0, TRUE, NEW.`bytes`);
  ELSEIF OLD.`bytes` <> NEW.`bytes` THEN
    CALL `adjust_s3_managed_object`(NEW.`accountId`, NEW.`objectId`, 0, 0, TRUE, NEW.`bytes`);
  END IF;
END;

CREATE TRIGGER `s3_managed_compression_delete` AFTER DELETE ON `compression_objects` FOR EACH ROW
CALL `adjust_s3_managed_object`(OLD.`accountId`, OLD.`objectId`, 0, 0, TRUE, NULL);

CREATE TRIGGER `s3_managed_upload_insert` AFTER INSERT ON `upload_sessions` FOR EACH ROW
CALL `adjust_s3_managed_bytes`(NEW.`target_connected_account_id`, IF(NEW.`status` IN ('s3_busy', 's3_multipart'), NEW.`size_bytes`, 0));

CREATE TRIGGER `s3_managed_upload_update` AFTER UPDATE ON `upload_sessions` FOR EACH ROW
BEGIN
  DECLARE before_bytes BIGINT DEFAULT IF(OLD.`status` IN ('s3_busy', 's3_multipart'), OLD.`size_bytes`, 0);
  DECLARE after_bytes BIGINT DEFAULT IF(NEW.`status` IN ('s3_busy', 's3_multipart'), NEW.`size_bytes`, 0);
  IF OLD.`target_connected_account_id` <=> NEW.`target_connected_account_id` THEN
    CALL `adjust_s3_managed_bytes`(NEW.`target_connected_account_id`, CAST(after_bytes AS DECIMAL(30,0)) - before_bytes);
  ELSE
    CALL `adjust_s3_managed_bytes`(OLD.`target_connected_account_id`, -before_bytes);
    CALL `adjust_s3_managed_bytes`(NEW.`target_connected_account_id`, after_bytes);
  END IF;
END;

CREATE TRIGGER `s3_managed_upload_delete` AFTER DELETE ON `upload_sessions` FOR EACH ROW
CALL `adjust_s3_managed_bytes`(OLD.`target_connected_account_id`, IF(OLD.`status` IN ('s3_busy', 's3_multipart'), -OLD.`size_bytes`, 0));

CREATE TRIGGER `s3_managed_artifact_insert` AFTER INSERT ON `private_artifacts` FOR EACH ROW
CALL `adjust_s3_managed_bytes`(NEW.`account_id`, NEW.`bytes`);

CREATE TRIGGER `s3_managed_artifact_update` AFTER UPDATE ON `private_artifacts` FOR EACH ROW
BEGIN
  IF OLD.`account_id` = NEW.`account_id` THEN
    CALL `adjust_s3_managed_bytes`(NEW.`account_id`, CAST(NEW.`bytes` AS DECIMAL(30,0)) - OLD.`bytes`);
  ELSE
    CALL `adjust_s3_managed_bytes`(OLD.`account_id`, -OLD.`bytes`);
    CALL `adjust_s3_managed_bytes`(NEW.`account_id`, NEW.`bytes`);
  END IF;
END;

CREATE TRIGGER `s3_managed_artifact_delete` AFTER DELETE ON `private_artifacts` FOR EACH ROW
CALL `adjust_s3_managed_bytes`(OLD.`account_id`, -OLD.`bytes`);

CREATE PROCEDURE `adjust_s3_managed_archive` (
  IN p_account CHAR(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci,
  IN p_owner CHAR(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci, IN p_bytes DECIMAL(30,0)
)
BEGIN
  IF p_bytes IS NOT NULL AND p_bytes <> 0 AND EXISTS (
    SELECT 1 FROM `connected_accounts` WHERE `id` = p_account AND `user_id` = p_owner
  ) THEN
    CALL `adjust_s3_managed_bytes`(p_account, p_bytes);
  END IF;
END;

CREATE TRIGGER `s3_managed_archive_insert` AFTER INSERT ON `archive_jobs` FOR EACH ROW
CALL `adjust_s3_managed_archive`(NEW.`accountId`, NEW.`userId`, NEW.`outputBytes`);

CREATE TRIGGER `s3_managed_archive_update` AFTER UPDATE ON `archive_jobs` FOR EACH ROW
BEGIN
  IF OLD.`accountId` = NEW.`accountId` AND OLD.`userId` = NEW.`userId` THEN
    CALL `adjust_s3_managed_archive`(NEW.`accountId`, NEW.`userId`, CAST(COALESCE(NEW.`outputBytes`, 0) AS DECIMAL(30,0)) - COALESCE(OLD.`outputBytes`, 0));
  ELSE
    CALL `adjust_s3_managed_archive`(OLD.`accountId`, OLD.`userId`, -OLD.`outputBytes`);
    CALL `adjust_s3_managed_archive`(NEW.`accountId`, NEW.`userId`, NEW.`outputBytes`);
  END IF;
END;

CREATE TRIGGER `s3_managed_archive_delete` AFTER DELETE ON `archive_jobs` FOR EACH ROW
CALL `adjust_s3_managed_archive`(OLD.`accountId`, OLD.`userId`, -OLD.`outputBytes`);
