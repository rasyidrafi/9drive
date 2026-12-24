-- Only for the disposable, freshly migrated MySQL benchmark database.
-- Mix 115k files including trash, videos, docs, ties, and 1k more from a second user.
SET NAMES utf8mb4;
SET SESSION cte_max_recursion_depth = 200000;
INSERT INTO users (id, name, email, password_hash, updated_at)
VALUES
  ('11111111-1111-4111-8111-111111111111', 'Bench Owner', 'bench-owner@example.invalid', 'bench-hash', NOW(3)),
  ('22222222-2222-4222-8222-222222222222', 'Other Owner', 'other-owner@example.invalid', 'bench-hash', NOW(3));

INSERT INTO connected_accounts (id, user_id, provider, provider_account_id, email, scopes, updated_at)
VALUES ('33333333-3333-4333-8333-333333333333', '11111111-1111-4111-8111-111111111111',
        'google_drive', 'bench-acct', 'bench-owner@example.invalid', JSON_ARRAY(), NOW(3));

INSERT INTO files (id, user_id, connected_account_id, provider, size_bytes, provider_file_id, name, mime_type,
                   status, starred, gallery_at, created_at, updated_at)
WITH RECURSIVE seq (n) AS (
  SELECT 0
  UNION ALL
  SELECT n + 1 FROM seq WHERE n + 1 < 115000
)
SELECT
  CONCAT('00000000-0000-4000-8000-', LPAD(n + 1, 12, '0')),
  '11111111-1111-4111-8111-111111111111',
  '33333333-3333-4333-8333-333333333333',
  'google_drive', 100, CONCAT('bench-provider-', n),
  CASE
    WHEN n >= 90000 AND n < 91000 THEN CONCAT('bench-beach-', LPAD(n - 90000, 5, '0'), '.jpg')
    WHEN n % 20 = 19 THEN CONCAT('bench-video-', LPAD(n, 5, '0'), '.mp4')
    WHEN n % 20 = 18 THEN CONCAT('bench-doc-', LPAD(n, 5, '0'), '.pdf')
    ELSE CONCAT('bench-photo-', LPAD(n, 5, '0'), '.jpg')
  END,
  CASE
    WHEN n >= 90000 AND n < 91000 THEN 'image/jpeg'
    WHEN n % 20 = 19 THEN 'video/mp4'
    WHEN n % 20 = 18 THEN 'application/pdf'
    ELSE 'image/jpeg'
  END,
  CASE WHEN n % 50 = 49 THEN 'deleted' ELSE 'active' END,
  CASE WHEN n % 100 = 0 THEN TRUE ELSE FALSE END,
  -- Same-second tie burst (13 rows) at n=50000..50012, otherwise a 3-year spread.
  CASE
    WHEN n BETWEEN 50000 AND 50012 THEN '2025-06-15 12:00:00.000'
    ELSE DATE_ADD('2024-01-01 00:00:00', INTERVAL (n * 947) SECOND) + INTERVAL (n % 997) SECOND
  END,
  DATE_ADD('2024-01-01 00:00:00', INTERVAL (n * 947) SECOND),
  DATE_ADD('2024-01-01 00:00:00', INTERVAL (n * 947) SECOND)
FROM seq;

-- 1,000 files of another owner: gallery queries for the benchmark owner must
-- never return them (owner-isolation spot check).
INSERT INTO files (id, user_id, connected_account_id, provider, size_bytes, provider_file_id, name, mime_type,
                   status, starred, gallery_at, created_at, updated_at)
WITH RECURSIVE seq (n) AS (
  SELECT 0
  UNION ALL
  SELECT n + 1 FROM seq WHERE n + 1 < 1000
)
SELECT
  CONCAT('99999999-9999-4999-8999-', LPAD(n + 1, 12, '0')),
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
  'google_drive', 100, CONCAT('other-provider-', n),
  CONCAT('other-photo-', LPAD(n, 5, '0'), '.jpg'),
  'image/jpeg', 'active', FALSE,
  DATE_ADD('2027-01-01 00:00:00', INTERVAL n MINUTE),
  DATE_ADD('2027-01-01 00:00:00', INTERVAL n MINUTE),
  DATE_ADD('2027-01-01 00:00:00', INTERVAL n MINUTE)
FROM seq;

-- One owned album holding every 100th benchmark file (~1000 members) so the
-- album walk can be exercised at depth; one foreign album with a file the
-- benchmark owner must not see through the album filter.
INSERT INTO albums (id, user_id, name, updated_at)
VALUES
  ('bench-album', '11111111-1111-4111-8111-111111111111', 'Bench album', NOW(3)),
  ('foreign-album', '22222222-2222-4222-8222-222222222222', 'Foreign album', NOW(3));

INSERT INTO album_files (album_id, file_id)
WITH RECURSIVE seq (n) AS (
  SELECT 0
  UNION ALL
  SELECT n + 1 FROM seq WHERE n + 1 < 1000
)
SELECT 'bench-album', CONCAT('00000000-0000-4000-8000-', LPAD(n * 100 + 1, 12, '0')) FROM seq;

INSERT INTO album_files (album_id, file_id)
VALUES ('foreign-album', '00000000-0000-4000-8000-000000000001');

ANALYZE TABLE files;

INSERT INTO user_sessions (id, user_id, refresh_token_hash, expires_at, updated_at)
VALUES ('bench-session', '11111111-1111-4111-8111-111111111111', 'bench-hash', DATE_ADD(NOW(3), INTERVAL 1 DAY), NOW(3));
