import type { DiscIntakeOverview } from "@rip-dvd/application";

const overviewUrl = "/api/disc-intake";
const reconnectDelayMs = 1_000;

export type ObservationStatus = "connecting" | "current" | "unavailable";

function receivedOverview(value: unknown): value is DiscIntakeOverview {
  const snapshot = value as Partial<DiscIntakeOverview> | null;
  return snapshot?.schemaVersion === 1 && typeof snapshot.observedAt === "string" &&
    (snapshot.counts === null || (typeof snapshot.counts?.active === "number" &&
      typeof snapshot.counts.saved === "number" && typeof snapshot.counts.needAttention === "number")) &&
    Array.isArray(snapshot.drives) && snapshot.drives.every((drive) => drive?.presentation?.status);
}

export function watchDiscIntake({ onOverview, onStatus }: {
  onOverview: (overview: DiscIntakeOverview) => void;
  onStatus: (status: ObservationStatus) => void;
}) {
  let cycle: AbortController | undefined;
  let events: EventSource | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;

  function retire() {
    cycle?.abort();
    events?.close();
    clearTimeout(retry);
    events = undefined;
    retry = undefined;
  }

  async function start(refresh: boolean) {
    retire();
    const controller = new AbortController();
    cycle = controller;
    const { signal } = controller;
    if (refresh) onStatus("connecting");

    const apply = (snapshot: unknown) => {
      if (!receivedOverview(snapshot)) throw new Error("Unexpected Disc intake overview");
      onOverview(snapshot);
      onStatus("current");
    };
    const disconnected = () => {
      if (signal.aborted) return;
      retire();
      onStatus("unavailable");
      retry = setTimeout(() => void start(false), reconnectDelayMs);
    };

    // Refresh reads once, then hands off to SSE. Within this cycle only one
    // transport can publish observations at a time.
    if (refresh) {
      try {
        const response = await fetch(overviewUrl, { cache: "no-store", signal });
        if (!response.ok) throw new Error("Disc intake overview unavailable");
        const snapshot: unknown = await response.json();
        if (!signal.aborted) apply(snapshot);
      } catch {
        if (!signal.aborted) onStatus("unavailable");
      }
    }
    if (signal.aborted) return;

    try {
      events = new EventSource(`${overviewUrl}/events`);
      events.addEventListener("disc-intake", (event: MessageEvent<string>) => {
        if (signal.aborted) return;
        try {
          apply(JSON.parse(event.data));
        } catch {
          disconnected();
        }
      });
      // An open connection alone supplies no application observation.
      events.addEventListener("error", disconnected);
    } catch {
      disconnected();
    }
  }

  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) void start(true);
  };
  window.addEventListener("pagehide", retire);
  window.addEventListener("pageshow", onPageShow);
  void start(true);
  return {
    refresh: () => void start(true),
    dispose() {
      retire();
      window.removeEventListener("pagehide", retire);
      window.removeEventListener("pageshow", onPageShow);
    },
  };
}
