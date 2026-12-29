-- Invalidate only disposable derived caches. The worker can regenerate them from the
-- original and the frame digests retained by the published analysis.
DELETE FROM ai_people_thumbnails;
DELETE FROM ai_canonical_previews;
ALTER TABLE ai_people_thumbnails
    DROP COLUMN image,
    ADD COLUMN object_key VARCHAR(512) NOT NULL,
    ADD COLUMN size_bytes INTEGER NOT NULL,
    ADD COLUMN digest CHAR(64) NOT NULL;
ALTER TABLE ai_canonical_previews
    DROP COLUMN bytes,
    ADD COLUMN object_key VARCHAR(512) NOT NULL;
