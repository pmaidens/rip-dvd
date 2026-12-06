CREATE TABLE `artwork_default_discoveries` (
	`media_type` text NOT NULL,
	`tmdb_id` integer NOT NULL,
	`season_number` integer NOT NULL,
	`kind` text NOT NULL,
	`minimum_width` integer NOT NULL,
	`maximum_width` integer NOT NULL,
	`version_id` text,
	`checked_at` integer NOT NULL,
	`result` text NOT NULL,
	CONSTRAINT `artwork_default_discoveries_pk` PRIMARY KEY(`media_type`, `tmdb_id`, `season_number`, `kind`, `minimum_width`, `maximum_width`),
	CONSTRAINT `fk_artwork_default_discoveries_version_id_artwork_versions_version_id_fk` FOREIGN KEY (`version_id`) REFERENCES `artwork_versions`(`version_id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE TABLE `artwork_withdrawals` (
	`provider_asset_id` text PRIMARY KEY
);
--> statement-breakpoint
ALTER TABLE `artwork_versions` ADD `season_number` integer;