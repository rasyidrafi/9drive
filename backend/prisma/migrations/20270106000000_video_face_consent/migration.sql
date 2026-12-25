ALTER TABLE ai_automation_policies ADD COLUMN video_face_consent BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN video_face_effective_after DATETIME(3) NULL;
ALTER TABLE ai_jobs ADD COLUMN video_face_consent BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN frame_digests JSON NULL;
