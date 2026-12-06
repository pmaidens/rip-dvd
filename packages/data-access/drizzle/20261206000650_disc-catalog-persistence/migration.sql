CREATE TABLE `disc_catalog_dispositions` (
	`revision_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	`episode_id` text,
	`target_id` text,
	`season_id` text,
	`value` text NOT NULL,
	CONSTRAINT `disc_catalog_dispositions_pk` PRIMARY KEY(`revision_id`, `ordinal`),
	CONSTRAINT `fk_disc_catalog_dispositions_revision_id_disc_catalog_revisions_id_fk` FOREIGN KEY (`revision_id`) REFERENCES `disc_catalog_revisions`(`id`) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE TABLE `disc_catalog_identification_subjects` (
	`disc_record_id` text PRIMARY KEY,
	`subject_revision` integer NOT NULL,
	`media_item_id` text NOT NULL,
	CONSTRAINT `fk_disc_catalog_identification_subjects_disc_record_id_disc_records_id_fk` FOREIGN KEY (`disc_record_id`) REFERENCES `disc_records`(`id`) ON DELETE RESTRICT,
	CONSTRAINT `fk_disc_catalog_identification_subjects_media_item_id_media_items_id_fk` FOREIGN KEY (`media_item_id`) REFERENCES `media_items`(`id`) ON DELETE RESTRICT,
	CONSTRAINT "disc_catalog_identification_subjects_disc_record_id_not_null" CHECK("disc_record_id" is not null)
);
--> statement-breakpoint
CREATE TABLE `disc_catalog_proposals` (
	`id` text PRIMARY KEY,
	`input` text NOT NULL,
	CONSTRAINT "disc_catalog_proposals_id_not_null" CHECK("id" is not null)
);
--> statement-breakpoint
CREATE TABLE `disc_catalog_revisions` (
	`id` text PRIMARY KEY,
	`disc_record_id` text NOT NULL,
	`previous_revision_id` text,
	`kind` text NOT NULL,
	`subject_id` text NOT NULL,
	`identification_revision` text NOT NULL,
	`identified_season_number` integer,
	`layout_revision` text NOT NULL,
	`review_required_dispositions` text NOT NULL,
	`completed` integer NOT NULL,
	`reason` text,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_disc_catalog_revisions_disc_record_id_disc_records_id_fk` FOREIGN KEY (`disc_record_id`) REFERENCES `disc_records`(`id`) ON DELETE RESTRICT,
	CONSTRAINT `fk_disc_catalog_revisions_previous_revision_id_disc_catalog_revisions_id_fk` FOREIGN KEY (`previous_revision_id`) REFERENCES `disc_catalog_revisions`(`id`) ON DELETE RESTRICT,
	CONSTRAINT "disc_catalog_revisions_id_not_null" CHECK("id" is not null)
);
--> statement-breakpoint
CREATE TABLE `disc_catalogs` (
	`disc_record_id` text PRIMARY KEY,
	`draft_revision` text,
	`completed_revision_id` text,
	CONSTRAINT `fk_disc_catalogs_disc_record_id_disc_records_id_fk` FOREIGN KEY (`disc_record_id`) REFERENCES `disc_records`(`id`) ON DELETE RESTRICT,
	CONSTRAINT `fk_disc_catalogs_draft_revision_disc_catalog_revisions_id_fk` FOREIGN KEY (`draft_revision`) REFERENCES `disc_catalog_revisions`(`id`) ON DELETE RESTRICT,
	CONSTRAINT `fk_disc_catalogs_completed_revision_id_disc_catalog_revisions_id_fk` FOREIGN KEY (`completed_revision_id`) REFERENCES `disc_catalog_revisions`(`id`) ON DELETE RESTRICT,
	CONSTRAINT "disc_catalogs_disc_record_id_not_null" CHECK("disc_record_id" is not null)
);
--> statement-breakpoint
CREATE TABLE `episode_roster_metadata` (
	`episode_id` text PRIMARY KEY,
	`missing_name` integer DEFAULT false NOT NULL,
	`tmdb_episode_id` integer UNIQUE,
	`snapshot_ref` text,
	CONSTRAINT `fk_episode_roster_metadata_episode_id_media_items_id_fk` FOREIGN KEY (`episode_id`) REFERENCES `media_items`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_episode_roster_metadata_snapshot_ref_tmdb_roster_snapshots_id_fk` FOREIGN KEY (`snapshot_ref`) REFERENCES `tmdb_roster_snapshots`(`id`) ON DELETE RESTRICT,
	CONSTRAINT "episode_roster_metadata_episode_id_not_null" CHECK("episode_id" is not null)
);
--> statement-breakpoint
CREATE TABLE `legacy_catalog_associations` (
	`archive_id` text PRIMARY KEY,
	`disc_record_id` text,
	CONSTRAINT `fk_legacy_catalog_associations_archive_id_original_disc_archives_id_fk` FOREIGN KEY (`archive_id`) REFERENCES `original_disc_archives`(`id`) ON DELETE RESTRICT,
	CONSTRAINT `fk_legacy_catalog_associations_disc_record_id_disc_records_id_fk` FOREIGN KEY (`disc_record_id`) REFERENCES `disc_records`(`id`) ON DELETE RESTRICT,
	CONSTRAINT "legacy_catalog_associations_archive_id_not_null" CHECK("archive_id" is not null)
);
--> statement-breakpoint
CREATE TABLE `legacy_catalog_association_epoch` (
	`id` integer PRIMARY KEY,
	`revision` integer DEFAULT 0 NOT NULL,
	CONSTRAINT "legacy_catalog_association_epoch_singleton" CHECK("id" = 1)
);
--> statement-breakpoint
CREATE TABLE `legacy_catalog_layouts` (
	`disc_record_id` text PRIMARY KEY,
	`value` text NOT NULL,
	CONSTRAINT `fk_legacy_catalog_layouts_disc_record_id_disc_records_id_fk` FOREIGN KEY (`disc_record_id`) REFERENCES `disc_records`(`id`) ON DELETE RESTRICT,
	CONSTRAINT "legacy_catalog_layouts_disc_record_id_not_null" CHECK("disc_record_id" is not null)
);
--> statement-breakpoint
CREATE TABLE `legacy_catalog_migration_receipts` (
	`unit_key` text NOT NULL,
	`revision` text NOT NULL,
	`staged_draft_revision` text,
	`outcome` text NOT NULL,
	CONSTRAINT `legacy_catalog_migration_receipts_pk` PRIMARY KEY(`unit_key`, `revision`),
	CONSTRAINT `fk_legacy_catalog_migration_receipts_staged_draft_revision_disc_catalog_revisions_id_fk` FOREIGN KEY (`staged_draft_revision`) REFERENCES `disc_catalog_revisions`(`id`) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE TABLE `legacy_catalog_selection_links` (
	`selection_id` text PRIMARY KEY,
	`archive_id` text NOT NULL,
	`catalog_revision_id` text,
	`outcome` text NOT NULL,
	CONSTRAINT `fk_legacy_catalog_selection_links_archive_id_legacy_catalog_associations_archive_id_fk` FOREIGN KEY (`archive_id`) REFERENCES `legacy_catalog_associations`(`archive_id`) ON DELETE RESTRICT,
	CONSTRAINT `fk_legacy_catalog_selection_links_catalog_revision_id_disc_catalog_revisions_id_fk` FOREIGN KEY (`catalog_revision_id`) REFERENCES `disc_catalog_revisions`(`id`) ON DELETE RESTRICT,
	CONSTRAINT "legacy_catalog_selection_links_selection_id_not_null" CHECK("selection_id" is not null)
);
--> statement-breakpoint
CREATE TABLE `tmdb_roster_snapshots` (
	`id` text PRIMARY KEY,
	`value` text NOT NULL,
	CONSTRAINT "tmdb_roster_snapshots_id_not_null" CHECK("id" is not null)
);
--> statement-breakpoint
CREATE INDEX `disc_catalog_dispositions_episode_idx` ON `disc_catalog_dispositions` (`episode_id`,`revision_id`);--> statement-breakpoint
CREATE INDEX `disc_catalog_dispositions_target_idx` ON `disc_catalog_dispositions` (`target_id`);--> statement-breakpoint
CREATE INDEX `disc_catalog_dispositions_season_idx` ON `disc_catalog_dispositions` (`season_id`);--> statement-breakpoint
CREATE INDEX `disc_catalog_revisions_disc_idx` ON `disc_catalog_revisions` (`disc_record_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `legacy_catalog_associations_disc_idx` ON `legacy_catalog_associations` (`disc_record_id`);--> statement-breakpoint
CREATE INDEX `legacy_catalog_selection_links_archive_idx` ON `legacy_catalog_selection_links` (`archive_id`);--> statement-breakpoint
CREATE INDEX `legacy_catalog_selection_links_revision_idx` ON `legacy_catalog_selection_links` (`catalog_revision_id`);
--> statement-breakpoint
CREATE TRIGGER media_items_tv_insert
BEFORE INSERT ON media_items
WHEN NEW.kind IN ('tv_show', 'season', 'episode')
BEGIN
  SELECT RAISE(ABORT, 'A TV Show must be a top-level Media Item')
    WHERE NEW.kind = 'tv_show' AND NEW.parent_id IS NOT NULL;
  SELECT RAISE(ABORT, 'A Season requires an approved number and a top-level TV Show parent')
    WHERE NEW.kind = 'season' AND (NEW.season_number IS NULL OR NOT EXISTS (
      SELECT 1 FROM media_items parent WHERE parent.id = NEW.parent_id AND parent.kind = 'tv_show' AND parent.parent_id IS NULL
    ));
  SELECT RAISE(ABORT, 'An Episode requires an approved number and a numbered Season under a TV Show')
    WHERE NEW.kind = 'episode' AND (NEW.episode_number IS NULL OR NOT EXISTS (
      SELECT 1 FROM media_items parent JOIN media_items show ON show.id = parent.parent_id
      WHERE parent.id = NEW.parent_id AND parent.kind = 'season' AND parent.season_number IS NOT NULL
        AND show.kind = 'tv_show' AND show.parent_id IS NULL
        AND (NEW.season_number IS NULL OR NEW.season_number = parent.season_number)
    ));
  SELECT RAISE(ABORT, 'The approved Season or Episode number is already in use under this parent')
    WHERE NEW.kind IN ('season', 'episode') AND EXISTS (
      SELECT 1 FROM media_items existing
      WHERE existing.id <> NEW.id AND existing.kind = NEW.kind AND existing.parent_id = NEW.parent_id
        AND ((NEW.kind = 'season' AND existing.season_number = NEW.season_number)
          OR (NEW.kind = 'episode' AND existing.episode_number = NEW.episode_number))
    );
END;
--> statement-breakpoint
CREATE TRIGGER media_items_tv_update
BEFORE UPDATE OF kind, parent_id, season_number, episode_number ON media_items
WHEN NEW.kind IN ('tv_show', 'season', 'episode')
BEGIN
  SELECT RAISE(ABORT, 'A TV Show must be a top-level Media Item')
    WHERE NEW.kind = 'tv_show' AND NEW.parent_id IS NOT NULL;
  SELECT RAISE(ABORT, 'A Season requires an approved number and a top-level TV Show parent')
    WHERE NEW.kind = 'season' AND (NEW.season_number IS NULL OR NOT EXISTS (
      SELECT 1 FROM media_items parent WHERE parent.id = NEW.parent_id AND parent.kind = 'tv_show' AND parent.parent_id IS NULL
    ));
  SELECT RAISE(ABORT, 'An Episode requires an approved number and a numbered Season under a TV Show')
    WHERE NEW.kind = 'episode' AND (NEW.episode_number IS NULL OR NOT EXISTS (
      SELECT 1 FROM media_items parent JOIN media_items show ON show.id = parent.parent_id
      WHERE parent.id = NEW.parent_id AND parent.kind = 'season' AND parent.season_number IS NOT NULL
        AND show.kind = 'tv_show' AND show.parent_id IS NULL
        AND (NEW.season_number IS NULL OR NEW.season_number = parent.season_number)
    ));
  SELECT RAISE(ABORT, 'The approved Season or Episode number is already in use under this parent')
    WHERE NEW.kind IN ('season', 'episode') AND EXISTS (
      SELECT 1 FROM media_items existing
      WHERE existing.id <> NEW.id AND existing.kind = NEW.kind AND existing.parent_id = NEW.parent_id
        AND ((NEW.kind = 'season' AND existing.season_number = NEW.season_number)
          OR (NEW.kind = 'episode' AND existing.episode_number = NEW.episode_number))
    );
END;
--> statement-breakpoint
CREATE TRIGGER media_items_keep_tv_parents
BEFORE UPDATE OF kind, parent_id ON media_items
WHEN NEW.kind IS NOT OLD.kind OR NEW.parent_id IS NOT OLD.parent_id
BEGIN
  SELECT RAISE(ABORT, 'A TV Media Item with roster links must keep its kind and parent')
    WHERE EXISTS (
      SELECT 1 FROM media_items child WHERE child.parent_id = OLD.id AND child.kind IN ('season', 'episode')
    ) OR EXISTS (
      SELECT 1 FROM episode_roster_metadata roster WHERE roster.episode_id = OLD.id
    );
END;
--> statement-breakpoint
INSERT INTO legacy_catalog_association_epoch (id) VALUES (1);
--> statement-breakpoint
CREATE TRIGGER legacy_catalog_archive_insert
AFTER INSERT ON original_disc_archives
BEGIN
  UPDATE legacy_catalog_association_epoch SET revision = revision + 1 WHERE id = 1;
END;
--> statement-breakpoint
CREATE TRIGGER legacy_catalog_archive_identity_change
AFTER UPDATE OF fingerprint, detected_disc_id, disc_kind, archive_format, archived_at ON original_disc_archives
WHEN NEW.fingerprint IS NOT OLD.fingerprint OR NEW.detected_disc_id IS NOT OLD.detected_disc_id
  OR NEW.disc_kind IS NOT OLD.disc_kind OR NEW.archive_format IS NOT OLD.archive_format
  OR NEW.archived_at IS NOT OLD.archived_at
BEGIN
  UPDATE legacy_catalog_association_epoch SET revision = revision + 1 WHERE id = 1;
END;
--> statement-breakpoint
CREATE TRIGGER legacy_catalog_archive_job_link
AFTER UPDATE OF disc_inspection_id, status, original_disc_archive_id ON archive_jobs
WHEN (NEW.status = 'completed' AND NEW.original_disc_archive_id IS NOT NULL)
  OR (OLD.status = 'completed' AND OLD.original_disc_archive_id IS NOT NULL)
BEGIN
  UPDATE legacy_catalog_association_epoch SET revision = revision + 1 WHERE id = 1;
END;
