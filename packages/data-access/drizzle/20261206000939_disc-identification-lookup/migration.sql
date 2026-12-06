CREATE TABLE `disc_identification_lookups` (
	`id` text PRIMARY KEY,
	`disc_record_id` text NOT NULL,
	`disc_inspection_id` text NOT NULL,
	`observed_label` text NOT NULL,
	`is_current` integer NOT NULL,
	`state` text NOT NULL,
	`reason` text NOT NULL,
	`attempt_count` integer DEFAULT 0 NOT NULL,
	`available_at` integer NOT NULL,
	`claim_token` text,
	`provider_paused_until` integer,
	CONSTRAINT `fk_disc_identification_lookups_disc_record_id_disc_records_id_fk` FOREIGN KEY (`disc_record_id`) REFERENCES `disc_records`(`id`) ON DELETE RESTRICT,
	CONSTRAINT `fk_disc_identification_lookups_disc_inspection_id_disc_inspections_id_fk` FOREIGN KEY (`disc_inspection_id`) REFERENCES `disc_inspections`(`id`) ON DELETE RESTRICT,
	CONSTRAINT "disc_identification_lookups_id_not_null" CHECK("id" is not null)
);
--> statement-breakpoint
ALTER TABLE `disc_records` ADD `identification_automatic_evidence` text;--> statement-breakpoint
CREATE UNIQUE INDEX `disc_identification_lookups_input` ON `disc_identification_lookups` (`disc_record_id`,`observed_label`);--> statement-breakpoint
CREATE UNIQUE INDEX `disc_identification_lookups_current` ON `disc_identification_lookups` (`disc_record_id`) WHERE "disc_identification_lookups"."is_current" = 1;--> statement-breakpoint
CREATE INDEX `disc_identification_lookups_ready` ON `disc_identification_lookups` (`available_at`) WHERE "disc_identification_lookups"."is_current" = 1 and "disc_identification_lookups"."state" in ('pending', 'searching');--> statement-breakpoint
CREATE INDEX `disc_identification_lookups_paused` ON `disc_identification_lookups` (`provider_paused_until`) WHERE "disc_identification_lookups"."provider_paused_until" is not null;

--> statement-breakpoint
-- Queue discs with a current successful inspection. Historical records can
-- queue on reinsertion without delaying current Archiving behind old lookups.
WITH observations AS (
  SELECT i.id, i.disc_record_id,
    coalesce(nullif(trim(i.volume_label), ''), nullif(trim(d.volume_label), ''), '') AS observed_label,
    i.completed_at,
    row_number() OVER (PARTITION BY i.disc_record_id ORDER BY i.completed_at DESC, i.id DESC) AS newest
  FROM disc_inspections i
  JOIN disc_records r ON r.id = i.disc_record_id
  JOIN disc_inspection_scans s ON s.disc_inspection_id = i.id
  LEFT JOIN detected_discs d ON d.id = i.detected_disc_id
  WHERE i.status = 'completed' AND i.is_current = 1 AND r.identification_decided_at IS NULL
)
INSERT INTO disc_identification_lookups
  (id, disc_record_id, disc_inspection_id, observed_label, is_current, state, reason, available_at)
SELECT lower(hex(randomblob(16))), disc_record_id, id, observed_label, 1, 'pending', 'queued', completed_at
FROM observations WHERE newest = 1;
