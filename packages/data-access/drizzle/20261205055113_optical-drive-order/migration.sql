CREATE TABLE `optical_drive_order` (
	`id` integer PRIMARY KEY,
	`revision` integer DEFAULT 0 NOT NULL,
	`drive_ids` text DEFAULT '[]' NOT NULL,
	`membership_secret` text DEFAULT (lower(hex(randomblob(32)))) NOT NULL,
	CONSTRAINT "optical_drive_order_singleton" CHECK("id" = 1)
);
--> statement-breakpoint
INSERT INTO `optical_drive_order` (`id`) VALUES (1);
--> statement-breakpoint
-- Once an order is saved, append when the registration commits, even if the clock changed.
CREATE TRIGGER `optical_drive_order_append_registration`
AFTER INSERT ON `optical_drives`
BEGIN
  UPDATE `optical_drive_order`
     SET `drive_ids` = json_insert(`drive_ids`, '$[#]', NEW.`id`)
   WHERE `id` = 1 AND `revision` > 0;
END;
