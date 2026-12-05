CREATE TABLE `disc_inspection_scans` (
	`disc_inspection_id` text PRIMARY KEY,
	`scan_data` text,
	CONSTRAINT `fk_disc_inspection_scans_disc_inspection_id_disc_inspections_id_fk` FOREIGN KEY (`disc_inspection_id`) REFERENCES `disc_inspections`(`id`) ON DELETE CASCADE,
	CONSTRAINT "disc_inspection_scans_id_not_null" CHECK("disc_inspection_id" is not null)
);
