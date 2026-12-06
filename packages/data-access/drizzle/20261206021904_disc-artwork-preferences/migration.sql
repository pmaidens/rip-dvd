CREATE TABLE `disc_artwork_preferences` (
	`disc_record_id` text PRIMARY KEY,
	`subject_revision` integer NOT NULL,
	`artwork_revision` integer NOT NULL,
	`choice` text NOT NULL,
	`decided_at` integer NOT NULL,
	CONSTRAINT `fk_disc_artwork_preferences_disc_record_id_disc_records_id_fk` FOREIGN KEY (`disc_record_id`) REFERENCES `disc_records`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `artwork_versions_subject_kind` ON `artwork_versions` (`media_type`,`tmdb_id`,`kind`,`season_number`);