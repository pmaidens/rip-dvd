CREATE TABLE `archive_playback_history` (
	`sequence` integer PRIMARY KEY AUTOINCREMENT,
	`id` text NOT NULL UNIQUE,
	`archive_id` text NOT NULL,
	`mapping_id` text NOT NULL,
	`source_revision` text NOT NULL,
	`checkpoint_revision` integer,
	`reviewed` integer NOT NULL,
	`value` text NOT NULL,
	CONSTRAINT `fk_archive_playback_history_archive_id_original_disc_archives_id_fk` FOREIGN KEY (`archive_id`) REFERENCES `original_disc_archives`(`id`) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE INDEX `archive_playback_history_archive_idx` ON `archive_playback_history` (`archive_id`,`sequence`);--> statement-breakpoint
CREATE INDEX `archive_playback_history_reviewed_idx` ON `archive_playback_history` (`archive_id`,`source_revision`,`mapping_id`,`reviewed`,`sequence`);