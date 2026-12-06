import { join } from "node:path";

import {
  suggestedMediaOutputRelativePath,
  type MediaItem,
  type MediaItemId,
} from "@rip-dvd/data-access";

function normalizedAbsolutePath(value: string): string | null {
  if (!value.startsWith("/") || value.includes("\0")) {
    return null;
  }
  const segments: string[] = [];
  for (const segment of value.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  return `/${segments.join("/")}`;
}

export function parseMediaOutputPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const requested = value.trim();
  if (requested.length === 0 || requested.length > 4_096) return null;
  const outputPath = normalizedAbsolutePath(requested);
  return outputPath?.toLowerCase().endsWith(".mkv") ? outputPath : null;
}

export function mediaOutputPath(value: unknown, mediaLibraryPath: string): string | null {
  const outputPath = parseMediaOutputPath(value);
  const library = normalizedAbsolutePath(mediaLibraryPath);
  if (
    library === null ||
    outputPath === null ||
    library === "/" ||
    !outputPath.startsWith(`${library}/`)
  ) return null;
  return outputPath;
}

export function encodeRequeueOutputBlockingReason(path: string, mediaLibraryPath?: string) {
  return mediaLibraryPath === undefined || mediaOutputPath(path, mediaLibraryPath) !== null ? null : {
    code: "ENCODE_OUTPUT_PATH_UNAVAILABLE",
    message: "The Encode Job's output must be an MKV path inside the current media library.",
  };
}

export function suggestedMediaOutputPath(input: {
  item: MediaItem;
  mediaItemsById: ReadonlyMap<MediaItemId, MediaItem>;
  mediaLibraryPath: string;
  selectionQualifier: string | null;
}): string | null {
  const relativePath = suggestedMediaOutputRelativePath(input);
  return relativePath === null ? null : mediaOutputPath(join(input.mediaLibraryPath, relativePath), input.mediaLibraryPath);
}
