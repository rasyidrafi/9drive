CREATE TABLE private_artifacts (
    id CHAR(36) NOT NULL,
    account_id CHAR(36) NOT NULL,
    user_id CHAR(36) NOT NULL,
    file_id CHAR(36) NOT NULL,
    object_key VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    digest CHAR(64) NOT NULL,
    bytes BIGINT NOT NULL,
    delete_after DATETIME(3) NULL,
    PRIMARY KEY (id),
    UNIQUE INDEX private_artifacts_account_id_object_key_key (account_id, object_key),
    INDEX private_artifacts_user_id_file_id_idx (user_id, file_id),
    INDEX private_artifacts_delete_after_idx (delete_after)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- Keep retained outputs out of temporary reservations on upgrades from a staged deployment.
UPDATE compression_objects o JOIN compression_jobs j ON o.jobId = j.id AND o.userId = j.userId AND o.objectId = j.objectId
SET o.state = 'retained'
WHERE o.state = 'staged' AND j.mode = 'derivative' AND j.status = 'completed';
