import { createApplicationOperations, type DiscIntakeOverview } from "@rip-dvd/application";
import type { DataAccess } from "@rip-dvd/data-access";

import { getDataAccess } from "../../../../lib/data-access";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function snapshotStream(
  read: (signal: AbortSignal) => Promise<DiscIntakeOverview>,
  signal: AbortSignal,
  intervalMs: number,
): Promise<ReadableStream<Uint8Array>> {
  // Finish the first observation before committing the stream's HTTP status.
  const lifetime = new AbortController();
  const observationSignal = AbortSignal.any([signal, lifetime.signal]);
  const initial = await read(observationSignal);
  const encoder = new TextEncoder();
  let cleanup: (() => void) | undefined;
  let closed = false;
  let reading = false;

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
      const timer = setInterval(async () => {
        if (closed || reading || (controller.desiredSize ?? 0) <= 0) return;
        reading = true;
        try {
          const snapshot = await read(observationSignal);
          if (!closed) send(snapshot);
        } catch (error) {
          if (!closed) {
            cleanup?.();
            controller.error(error);
          }
        } finally {
          reading = false;
        }
      }, intervalMs);
      signal.addEventListener("abort", abort, { once: true });
      cleanup = () => {
        closed = true;
        lifetime.abort();
        clearInterval(timer);
        signal.removeEventListener("abort", abort);
      };
    },
    cancel() {
      cleanup?.();
    },
  });
}

export async function createDiscIntakeEventRoute(
  request: Request,
  getAccess: () => DataAccess = getDataAccess,
  intervalMs = 1_000,
): Promise<Response> {
  try {
    const { readDiscIntakeOverview } = createApplicationOperations(getAccess());
    return new Response(await snapshotStream(readDiscIntakeOverview, request.signal, intervalMs), {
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

export function GET(request: Request): Promise<Response> {
  return createDiscIntakeEventRoute(request);
}
