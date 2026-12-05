CREATE TABLE `dvd_recovery_handoffs` (
	`original_disc_archive_id` text PRIMARY KEY,
	`scratch_path` text NOT NULL,
	`finish_key` text UNIQUE,
	`finish_attempt_id` text,
	`finish_checkpoint_digest` text,
	`binding_digest` text,
	`cleanup_complete` integer DEFAULT false NOT NULL,
	`failure_code` text,
	CONSTRAINT `fk_dvd_recovery_handoffs_original_disc_archive_id_original_disc_archives_id_fk` FOREIGN KEY (`original_disc_archive_id`) REFERENCES `original_disc_archives`(`id`) ON DELETE RESTRICT,
	CONSTRAINT "dvd_recovery_handoffs_id_not_null" CHECK("original_disc_archive_id" is not null)
);
