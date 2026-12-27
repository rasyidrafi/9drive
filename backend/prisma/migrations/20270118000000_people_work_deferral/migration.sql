ALTER TABLE `ai_people_work`
  ADD COLUMN `ready_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  ADD INDEX `ai_people_work_ready_idx` (`user_id`, `ready_at`, `pass`, `face_id`);
