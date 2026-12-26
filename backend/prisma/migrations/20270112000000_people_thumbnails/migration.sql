CREATE TABLE `ai_people_thumbnails` (
    `user_id` CHAR(36) NOT NULL,
    `face_id` CHAR(64) NOT NULL,
    `identity` CHAR(64) NOT NULL,
    `proof` CHAR(64) NOT NULL,
    `image` MEDIUMBLOB NOT NULL,
    PRIMARY KEY (`user_id`, `face_id`),
    CONSTRAINT `ai_people_thumbnails_user_id_face_id_fkey`
      FOREIGN KEY (`user_id`, `face_id`) REFERENCES `ai_people_faces` (`user_id`, `id`)
      ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
