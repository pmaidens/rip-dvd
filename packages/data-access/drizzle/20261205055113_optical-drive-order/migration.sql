CREATE TABLE `optical_drive_order` (
	`id` integer PRIMARY KEY,
	`revision` integer DEFAULT 0 NOT NULL,
	`drive_ids` text DEFAULT '[]' NOT NULL,
	`membership_secret` text DEFAULT (lower(hex(randomblob(32)))) NOT NULL,
	CONSTRAINT "optical_drive_order_singleton" CHECK("id" = 1)
);
--> statement-breakpoint
INSERT INTO `optical_drive_order` (`id`) VALUES (1);
