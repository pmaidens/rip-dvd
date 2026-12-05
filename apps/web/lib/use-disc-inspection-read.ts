import { useEffect, useState } from "react";

export type InspectionRead<T> = {
  value?: T;
  error?: "missing" | "stale" | "temporary";
  pending: boolean;
};

export function useDiscInspectionRead<T>(
  url: string,
  pollMs?: number,
): InspectionRead<T> & { reload: () => void } {
  const [revision, setRevision] = useState(0);
  const [read, setRead] = useState<InspectionRead<T> & { url: string }>({ url, pending: true });

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let loading = false;
    const { signal } = controller;

    const load = async (showPending: boolean) => {
      if (loading) return;
      loading = true;
      clearTimeout(timer);
      if (showPending) {
        setRead((previous) => ({ url, value: previous.url === url ? previous.value : undefined, pending: true }));
      }
      try {
        const response = await fetch(url, { cache: "no-store", signal });
        if (response.ok) {
          const value: T = await response.json();
          if (!signal.aborted) setRead({ url, value, pending: false });
        } else if (!signal.aborted) {
          if (response.status === 404 || response.status === 409) {
            setRead({ url, error: response.status === 404 ? "missing" : "stale", pending: false });
          } else {
            throw new Error("Disc Inspection read unavailable");
          }
        }
      } catch {
        if (!signal.aborted) setRead((previous) => ({
          url, value: previous.url === url ? previous.value : undefined, error: "temporary", pending: false,
        }));
      } finally {
        loading = false;
        if (!signal.aborted && pollMs !== undefined) timer = setTimeout(() => void load(false), pollMs);
      }
    };

    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) void load(true);
    };
    if (pollMs !== undefined) window.addEventListener("pageshow", restore);
    void load(true);
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener("pageshow", restore);
    };
  }, [url, revision, pollMs]);

  return {
    ...(read.url === url ? read : { pending: true }),
    reload: () => setRevision((current) => current + 1),
  };
}
