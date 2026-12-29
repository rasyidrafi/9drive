ALTER TABLE `thumbnail_overrides` ADD COLUMN `thumbnailReceipt` JSON NULL, ADD COLUMN `posterReceipt` JSON NULL;
-- Regenerate existing frames from their saved position without disturbing newer requests.
UPDATE `thumbnail_overrides` AS o JOIN `files` AS f ON f.id = o.fileId
SET o.requestId = SHA2(UUID(), 256), o.requestSource = f.thumbnailOverrideSource,
    o.requestTimestampMs = o.timestampMs, o.requestX = f.thumbnailPositionX, o.requestY = f.thumbnailPositionY,
    o.requestStatus = 'queued', o.attempts = 0, o.availableAt = UTC_TIMESTAMP(3)
WHERE o.requestId IS NULL AND o.version = f.thumbnailOverrideVersion AND o.timestampMs IS NOT NULL AND f.thumbnailOverrideSource IS NOT NULL;
ALTER TABLE `thumbnail_overrides` DROP COLUMN `thumbnail`, DROP COLUMN `poster`;
