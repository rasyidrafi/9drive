ALTER TABLE `ai_people_faces`
  ADD COLUMN `sample_index` INTEGER NOT NULL DEFAULT -1,
  ADD COLUMN `ignored` BOOLEAN NOT NULL DEFAULT FALSE,
  DROP INDEX `ai_people_face_slot_key`,
  ADD UNIQUE INDEX `ai_people_face_sample_key` (`result_id`, `slot`, `sample_index`);
