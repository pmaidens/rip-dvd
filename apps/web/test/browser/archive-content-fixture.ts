import { DatabaseSync } from "node:sqlite";

import { createRawDvdContentIdHasher } from "@rip-dvd/data-access/dvd-content-id";

/** Record the raw identity of synthetic archive bytes alongside their metadata fingerprint. */
export function recordArchiveContentId(databasePath: string, archiveId: string, bytes: Uint8Array) {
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
