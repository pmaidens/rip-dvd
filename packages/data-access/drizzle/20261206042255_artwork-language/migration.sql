CREATE TABLE `artwork_language_settings` (
	`id` integer PRIMARY KEY,
	`language` text NOT NULL,
	`revision` integer NOT NULL,
	CONSTRAINT "artwork_language_settings_singleton" CHECK("id" = 1),
	CONSTRAINT "artwork_language_settings_code" CHECK("language" glob '[a-z][a-z]'),
	CONSTRAINT "artwork_language_settings_revision" CHECK("revision" > 0)
);
--> statement-breakpoint
CREATE TABLE `__new_artwork_default_discoveries` (
	`media_type` text NOT NULL,
	`tmdb_id` integer NOT NULL,
	`season_number` integer NOT NULL,
	`kind` text NOT NULL,
	`preferred_language` text DEFAULT 'en' NOT NULL,
	`minimum_width` integer NOT NULL,
	`maximum_width` integer NOT NULL,
	`version_id` text,
	`checked_at` integer NOT NULL,
	`result` text NOT NULL,
	CONSTRAINT `artwork_default_discoveries_pk` PRIMARY KEY(`media_type`, `tmdb_id`, `season_number`, `kind`, `preferred_language`, `minimum_width`, `maximum_width`),
	CONSTRAINT `fk_artwork_default_discoveries_version_id_artwork_versions_version_id_fk` FOREIGN KEY (`version_id`) REFERENCES `artwork_versions`(`version_id`) ON DELETE SET NULL
);
--> statement-breakpoint
INSERT INTO `__new_artwork_default_discoveries`(`media_type`, `tmdb_id`, `season_number`, `kind`, `minimum_width`, `maximum_width`, `version_id`, `checked_at`, `result`) SELECT `media_type`, `tmdb_id`, `season_number`, `kind`, `minimum_width`, `maximum_width`, `version_id`, `checked_at`, `result` FROM `artwork_default_discoveries`;--> statement-breakpoint
DROP TABLE `artwork_default_discoveries`;--> statement-breakpoint
ALTER TABLE `__new_artwork_default_discoveries` RENAME TO `artwork_default_discoveries`;
