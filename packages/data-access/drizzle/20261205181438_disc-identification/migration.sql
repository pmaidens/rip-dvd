ALTER TABLE `disc_records` ADD `identification_identity` text;--> statement-breakpoint
ALTER TABLE `disc_records` ADD `identification_subject_revision` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `disc_records` ADD `identification_decision_revision` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `disc_records` ADD `identification_decided_at` integer;--> statement-breakpoint
CREATE INDEX `disc_inspections_record_created_idx` ON `disc_inspections` (`disc_record_id`,`created_at`,`id`);