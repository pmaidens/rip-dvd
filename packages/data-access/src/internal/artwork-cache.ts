import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { and, eq, lte, sql } from "drizzle-orm";
import type { NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";

import type { ArtworkCacheAccess, TmdbIdentity } from "../types.js";
import { artworkPreviewDiscoveries, artworkVersions } from "./schema.js";

function digest(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}

function isMissing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function createArtworkCache(database: NodeSQLiteDatabase, databasePath: string): ArtworkCacheAccess {
  const root = databasePath === ":memory:" ? null : join(dirname(resolve(databasePath)), "artwork", "v1");

  function versionPath(versionId: string) {
    return root && /^[0-9a-f]{64}$/u.test(versionId) ? join(root, versionId.slice(0, 2), versionId) : null;
  }

  async function hasFile(versionId: string) {
    const path = versionPath(versionId);
    if (!path) return false;
    try {
      return (await lstat(path)).isFile();
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  function findVersion(versionId: string) {
    return database.select().from(artworkVersions).where(eq(artworkVersions.versionId, versionId)).get() ?? null;
  }

  function subjectMatch({ mediaType, tmdbId }: TmdbIdentity) {
    return and(eq(artworkPreviewDiscoveries.mediaType, mediaType), eq(artworkPreviewDiscoveries.tmdbId, tmdbId));
  }

  return {
    findPreview(subject) {
      const discovery = database.select({ checkedAt: artworkPreviewDiscoveries.checkedAt, version: artworkVersions })
        .from(artworkPreviewDiscoveries)
        .leftJoin(artworkVersions, eq(artworkPreviewDiscoveries.versionId, artworkVersions.versionId))
        .where(subjectMatch(subject)).get();
      return discovery ?? null;
    },
    hasFile,
    async readFile(versionId) {
      const path = versionPath(versionId);
      if (!path) return null;
      const version = findVersion(versionId);
      if (!version) return null;
      try {
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          if (!(await file.stat()).isFile()) return null;
          return { bytes: await file.readFile(), contentType: version.contentType };
        } finally {
          await file.close();
        }
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
    recordPreviewDiscovery(subject, checkedAt, versionId) {
      database.insert(artworkPreviewDiscoveries).values({ ...subject, checkedAt, versionId })
        .onConflictDoUpdate({
          target: [artworkPreviewDiscoveries.mediaType, artworkPreviewDiscoveries.tmdbId],
          set: { checkedAt, versionId: versionId ?? sql`${artworkPreviewDiscoveries.versionId}` },
          setWhere: lte(artworkPreviewDiscoveries.checkedAt, checkedAt),
        }).run();
    },
    async publishVersion(input, bytes) {
      const byteDigest = digest(bytes);
      const { provider, mediaType, tmdbId, kind, providerAssetId, rendition } = input;
      const versionId = digest(JSON.stringify([provider, mediaType, tmdbId, kind, providerAssetId, rendition, byteDigest]));
      const path = versionPath(versionId);
      if (!path) throw new Error("Artwork requires a persistent application data volume.");

      if (!(await hasFile(versionId))) {
        await mkdir(dirname(path), { recursive: true });
        const partial = join(dirname(path), `.${randomUUID()}.partial`);
        try {
          const file = await open(partial, "wx");
          try {
            await file.writeFile(bytes);
            await file.sync();
          } finally {
            await file.close();
          }
          // Concurrent publishers of the same ID have identical bytes.
          await rename(partial, path);
        } finally {
          await rm(partial, { force: true });
        }
      }

      database.insert(artworkVersions).values({ ...input, versionId, digest: byteDigest, acquiredAt: Date.now() })
        .onConflictDoNothing().run();
      return { ...input, versionId };
    },
  };
}
