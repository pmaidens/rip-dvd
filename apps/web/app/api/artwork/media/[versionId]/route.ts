import { createApplicationOperations } from "@rip-dvd/application";
import type { DataAccess } from "@rip-dvd/data-access";

import { getDataAccess } from "../../../../../lib/data-access";

export const dynamic = "force-dynamic";

export async function createArtworkMediaResponse(versionId: string, getAccess: () => DataAccess = getDataAccess) {
  const headers = new Headers({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  if (!/^[a-f0-9]{64}$/u.test(versionId)) return new Response(null, { status: 404, headers });
  try {
    const media = await createApplicationOperations(getAccess()).readArtworkMedia(versionId);
    if (!media) return new Response(null, { status: 404, headers });
    headers.set("Content-Type", media.contentType);
    return new Response(new Uint8Array(media.bytes), { headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}

export async function GET(_request: Request, { params }: { params: Promise<{ versionId: string }> }) {
  return createArtworkMediaResponse((await params).versionId);
}
