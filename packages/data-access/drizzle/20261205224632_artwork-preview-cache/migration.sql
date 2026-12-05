CREATE TABLE `artwork_preview_discoveries` (
	`media_type` text NOT NULL,
	`tmdb_id` integer NOT NULL,
	`version_id` text,
	`checked_at` integer NOT NULL,
	CONSTRAINT `artwork_preview_discoveries_pk` PRIMARY KEY(`media_type`, `tmdb_id`),
	CONSTRAINT `fk_artwork_preview_discoveries_version_id_artwork_versions_version_id_fk` FOREIGN KEY (`version_id`) REFERENCES `artwork_versions`(`version_id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE TABLE `artwork_versions` (
	`version_id` text PRIMARY KEY,
	`provider` text NOT NULL,
	`media_type` text NOT NULL,
	`tmdb_id` integer NOT NULL,
	`kind` text NOT NULL,
	`provider_asset_id` text NOT NULL,
	`rendition` text NOT NULL,
	`digest` text NOT NULL,
	`language` text,
	`content_type` text NOT NULL,
	`width` integer NOT NULL,
	`height` integer NOT NULL,
	`acquired_at` integer NOT NULL
);
