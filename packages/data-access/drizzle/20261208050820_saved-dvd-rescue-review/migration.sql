CREATE TABLE `saved_dvd_rescue_reviews` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`archive_id` text NOT NULL,
	`record` text NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_saved_dvd_rescue_reviews_archive_id_original_disc_archives_id_fk` FOREIGN KEY (`archive_id`) REFERENCES `original_disc_archives`(`id`) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE INDEX `saved_dvd_rescue_reviews_archive_id` ON `saved_dvd_rescue_reviews` (`archive_id`,`id`);