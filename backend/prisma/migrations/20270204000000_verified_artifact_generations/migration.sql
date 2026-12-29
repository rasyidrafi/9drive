-- Worker readback is bound to a single immutable storage generation.
ALTER TABLE private_artifacts
    ADD COLUMN verified_etag VARCHAR(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL;
