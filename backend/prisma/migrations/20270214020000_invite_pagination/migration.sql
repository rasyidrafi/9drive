ALTER TABLE `workspace_invites`
  ADD INDEX `workspace_invites_sent_page_idx` (`inviter_id`, `revoked_at`, `created_at`, `id`),
  ADD INDEX `workspace_invites_received_page_idx` (`invitee_email`, `revoked_at`, `created_at`, `id`);

-- Accept existing targeted invitations that previously depended on the sender opening their list.
UPDATE `workspace_invites` AS `invite`
  JOIN `users` AS `recipient` ON `recipient`.`email` = `invite`.`invitee_email`
SET `invite`.`status` = 'accepted',
    `invite`.`accepted_at` = GREATEST(`invite`.`created_at`, `recipient`.`created_at`),
    `invite`.`updated_at` = CURRENT_TIMESTAMP(3)
WHERE `invite`.`status` = 'pending' AND `invite`.`revoked_at` IS NULL AND `invite`.`target_id` <> '';
