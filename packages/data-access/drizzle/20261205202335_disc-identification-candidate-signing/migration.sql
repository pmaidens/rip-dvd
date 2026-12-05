CREATE TABLE `disc_identification_signing_key` (
	`id` integer PRIMARY KEY,
	`secret` text DEFAULT (lower(hex(randomblob(32)))) NOT NULL,
	CONSTRAINT "disc_identification_signing_key_singleton" CHECK("id" = 1)
);
--> statement-breakpoint
INSERT INTO `disc_identification_signing_key` (`id`) VALUES (1);
