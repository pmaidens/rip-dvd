CREATE TABLE `archive_review_rearchive_plans` (
	`fresh_archive_id` text PRIMARY KEY,
	`source_archive_id` text NOT NULL,
	`plan` text NOT NULL,
	`decision` text,
	CONSTRAINT `fk_archive_review_rearchive_plans_fresh_archive_id_original_disc_archives_id_fk` FOREIGN KEY (`fresh_archive_id`) REFERENCES `original_disc_archives`(`id`) ON DELETE RESTRICT,
	CONSTRAINT `fk_archive_review_rearchive_plans_source_archive_id_original_disc_archives_id_fk` FOREIGN KEY (`source_archive_id`) REFERENCES `original_disc_archives`(`id`) ON DELETE RESTRICT,
	CONSTRAINT "archive_review_rearchive_plans_fresh_archive_id_not_null" CHECK("fresh_archive_id" is not null)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `archive_review_rearchive_accepted_source_idx` ON `archive_review_rearchive_plans` (`source_archive_id`) WHERE "archive_review_rearchive_plans"."decision" is not null;