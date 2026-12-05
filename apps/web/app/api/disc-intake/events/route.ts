import { createApplicationOperations, type DiscIntakeOverview } from "@rip-dvd/application";
import type { DataAccess } from "@rip-dvd/data-access";

import { getDataAccess } from "../../../../lib/data-access";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function snapshotStream(
  read: () => DiscIntakeOverview,
  signal: AbortSignal,
  intervalMs: number,
): ReadableStream<Uint8Array> {
  // Finish the first observation before committing the stream's HTTP status.
  const initial = read();
  const encoder = new TextEncoder();
  let cleanup: (() => void) | undefined;

  return new ReadableStream({
    start(controller) {
      if (signal.aborted) {
        controller.close();
        return;
      }
      const send = (snapshot: DiscIntakeOverview) => controller.enqueue(
        encoder.encode(`event: disc-intake\ndata: ${JSON.stringify(snapshot)}\n\n`),
      );
      const abort = () => {
        cleanup?.();
        controller.close();
      };
      send(initial);
      const timer = setInterval(() => {
        if ((controller.desiredSize ?? 0) <= 0) return;
        try {
          send(read());
        } catch (error) {
          cleanup?.();
          controller.error(error);
        }
      }, intervalMs);
      signal.addEventListener("abort", abort, { once: true });
      cleanup = () => {
        clearInterval(timer);
        signal.removeEventListener("abort", abort);
      };
    },
    cancel() {
      cleanup?.();
    },
  });
}

export function createDiscIntakeEventRoute(
  request: Request,
  getAccess: () => DataAccess = getDataAccess,
  intervalMs = 1_000,
): Response {
  try {
    const { readDiscIntakeOverview } = createApplicationOperations(getAccess());
    return new Response(snapshotStream(readDiscIntakeOverview, request.signal, intervalMs), {
      headers: {
        "Cache-Control": "no-store, no-transform",
        "Content-Type": "text/event-stream; charset=utf-8",
        "X-Accel-Buffering": "no",
      },
    });
  } catch {
    return new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}

export function GET(request: Request): Response {
  return createDiscIntakeEventRoute(request);
}
