import { DatabaseSync } from "node:sqlite";

/** Record the raw identity of synthetic archive bytes alongside their metadata fingerprint. */
export async function recordArchiveContentId(databasePath: string, archiveId: string, bytes: Uint8Array) {
  const { createRawDvdContentIdHasher } = await import("@rip-dvd/data-access/dvd-content-id");
  const hash = createRawDvdContentIdHasher(bytes.length);
  hash.update(bytes);
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare("INSERT INTO original_disc_archive_content_ids (original_disc_archive_id, content_id) VALUES (?, ?)")
      .run(archiveId, hash.digest());
  } finally {
    db.close();
  }
}
