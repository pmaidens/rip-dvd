CREATE TABLE `disc_records` (
	`id` text PRIMARY KEY,
	`dvd_metadata_fingerprint` text NOT NULL UNIQUE,
	`created_at` integer NOT NULL,
	CONSTRAINT "disc_records_id_not_null" CHECK("id" is not null)
);
--> statement-breakpoint
ALTER TABLE `detected_discs` ADD `disc_record_id` text REFERENCES disc_records(id) ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE `disc_inspections` ADD `disc_record_id` text REFERENCES disc_records(id) ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE `disc_inspections` ADD `disc_record_unresolved_reason` text;