CREATE TABLE `disc_inspection_scans` (
	`disc_inspection_id` text PRIMARY KEY,
	`scan_data` text,
	CONSTRAINT `fk_disc_inspection_scans_disc_inspection_id_disc_inspections_id_fk` FOREIGN KEY (`disc_inspection_id`) REFERENCES `disc_inspections`(`id`) ON DELETE CASCADE,
	CONSTRAINT "disc_inspection_scans_id_not_null" CHECK("disc_inspection_id" is not null)
);
--> statement-breakpoint
ALTER TABLE `disc_inspection_attempts` ADD `bytes_hashed` integer;
--> statement-breakpoint
ALTER TABLE `disc_inspection_attempts` ADD `total_bytes` integer;
--> statement-breakpoint
-- The parent can only establish measured progress for its matching attempt.
UPDATE `disc_inspection_attempts` AS attempt
SET `bytes_hashed` = inspection.`bytes_hashed`, `total_bytes` = inspection.`total_bytes`
FROM `disc_inspections` AS inspection
WHERE attempt.`disc_inspection_id` = inspection.`id`
  AND attempt.`attempt_number` = inspection.`attempt_count`
  AND attempt.`started_at` = inspection.`attempt_started_at`
  AND inspection.`bytes_hashed` IS NOT NULL;
