CREATE TABLE `release_label_reviews` (
	`normalized_label` text PRIMARY KEY,
	`revision` integer NOT NULL,
	CONSTRAINT "release_label_reviews_label_not_null" CHECK("normalized_label" is not null)
);
--> statement-breakpoint
CREATE TABLE `release_memberships` (
	`release_id` text NOT NULL,
	`disc_record_id` text NOT NULL,
	`disc_number` text,
	`role` text,
	`revision` integer NOT NULL,
	CONSTRAINT `release_memberships_pk` PRIMARY KEY(`release_id`, `disc_record_id`),
	CONSTRAINT `fk_release_memberships_release_id_releases_id_fk` FOREIGN KEY (`release_id`) REFERENCES `releases`(`id`) ON DELETE RESTRICT,
	CONSTRAINT `fk_release_memberships_disc_record_id_disc_records_id_fk` FOREIGN KEY (`disc_record_id`) REFERENCES `disc_records`(`id`) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE TABLE `releases` (
	`id` text PRIMARY KEY,
	`label` text NOT NULL,
	`normalized_label` text NOT NULL,
	`details` text,
	`normalized_details` text,
	`membership_revision` integer NOT NULL,
	CONSTRAINT `fk_releases_normalized_label_release_label_reviews_normalized_label_fk` FOREIGN KEY (`normalized_label`) REFERENCES `release_label_reviews`(`normalized_label`) ON DELETE RESTRICT,
	CONSTRAINT "releases_id_not_null" CHECK("id" is not null)
);
--> statement-breakpoint
CREATE INDEX `release_memberships_disc_idx` ON `release_memberships` (`disc_record_id`,`release_id`);--> statement-breakpoint
CREATE INDEX `releases_label_idx` ON `releases` (`normalized_label`,`id`);--> statement-breakpoint
CREATE INDEX `releases_packaging_details_idx` ON `releases` (`normalized_label`,`normalized_details`);