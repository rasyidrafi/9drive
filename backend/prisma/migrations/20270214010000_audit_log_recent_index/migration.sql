CREATE INDEX `audit_logs_recent_idx` ON `audit_logs`(`user_id`, `created_at`, `id`);
DROP INDEX `audit_logs_user_id_idx` ON `audit_logs`;
