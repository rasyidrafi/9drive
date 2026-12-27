CREATE TABLE `processing_builtin` (
  `id` INTEGER NOT NULL,
  `heartbeatAt` DATETIME(3) NULL,
  `concurrency` INTEGER NOT NULL DEFAULT 1,
  `tasks` JSON NULL,
  `resources` JSON NULL,
  `capabilities` JSON NULL,
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

INSERT INTO `processing_builtin` (`id`) VALUES (1);
