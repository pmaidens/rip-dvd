CREATE TABLE `saved_dvd_rescue_acceptances` (
	`sequence` integer PRIMARY KEY AUTOINCREMENT,
	`review_id` integer NOT NULL,
	`decision` text NOT NULL,
	CONSTRAINT `fk_saved_dvd_rescue_acceptances_review_id_saved_dvd_rescue_reviews_id_fk` FOREIGN KEY (`review_id`) REFERENCES `saved_dvd_rescue_reviews`(`id`) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE INDEX `saved_dvd_rescue_acceptances_review` ON `saved_dvd_rescue_acceptances` (`review_id`,`sequence`);
--> statement-breakpoint
CREATE TRIGGER saved_dvd_rescue_acceptances_immutable_update BEFORE UPDATE ON saved_dvd_rescue_acceptances
BEGIN SELECT RAISE(ABORT, 'saved DVD rescue acceptance is immutable'); END;
--> statement-breakpoint
CREATE TRIGGER saved_dvd_rescue_acceptances_immutable_delete BEFORE DELETE ON saved_dvd_rescue_acceptances
BEGIN SELECT RAISE(ABORT, 'saved DVD rescue acceptance is immutable'); END;
