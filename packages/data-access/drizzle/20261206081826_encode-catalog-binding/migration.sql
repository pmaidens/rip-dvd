ALTER TABLE `encode_jobs` ADD `catalog_binding` text;--> statement-breakpoint
CREATE INDEX `archive_playback_history_binding_idx` ON `archive_playback_history` (json_extract("value", '$.binding.id'),`sequence`);--> statement-breakpoint
ALTER TABLE `encode_jobs` ADD `requeue_generation` integer DEFAULT 0 NOT NULL;
