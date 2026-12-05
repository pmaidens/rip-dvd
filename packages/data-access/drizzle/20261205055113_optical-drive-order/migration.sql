CREATE TABLE `optical_drive_order` (
	`id` integer PRIMARY KEY,
	`revision` integer DEFAULT 0 NOT NULL,
	`drive_ids` text DEFAULT '[]' NOT NULL,
	`registration_ids` text DEFAULT '[]' NOT NULL,
	`membership_secret` text DEFAULT (lower(hex(randomblob(32)))) NOT NULL,
	CONSTRAINT "optical_drive_order_singleton" CHECK("id" = 1)
);
--> statement-breakpoint
INSERT INTO `optical_drive_order` (`id`, `registration_ids`)
SELECT 1, json_group_array(`id`)
  FROM (SELECT `id` FROM `optical_drives` ORDER BY `created_at`, `id`);
--> statement-breakpoint
-- Keep a registration sequence for default ordering and stable duplicate-name labels.
CREATE TRIGGER `optical_drive_order_append_registration`
AFTER INSERT ON `optical_drives`
BEGIN
  UPDATE `optical_drive_order`
     SET `registration_ids` = json_insert(`registration_ids`, '$[#]', NEW.`id`)
   WHERE `id` = 1;
END;
