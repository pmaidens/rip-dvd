import { useEffect, useRef, useState } from "react";

export type IntakeRead<T> = {
  value?: T;
  error?: "missing" | "stale" | "temporary";
  pending: boolean;
};

export function useDiscIntakeRead<T>(
  url: string,
  options?: { intervalMs?: number; pinUrl?: (url: string, result: T) => string; enabled?: boolean; binding?: string },
): IntakeRead<T> & { reload: (options?: { refreshHead: boolean }) => void } {
  const { intervalMs, pinUrl, enabled = true, binding } = options ?? {};
  const pinned = useRef<{ url: string; nextUrl: string } | null>(null);
  const [revision, setRevision] = useState({ count: 0, refreshHead: false });
  const [read, setRead] = useState<IntakeRead<T> & { url: string }>({ url, pending: true });

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let loading = false;
    if (revision.refreshHead || pinned.current?.url !== url) pinned.current = null;
    const { signal } = controller;

    const load = async (showPending: boolean) => {
      if (loading) return;
      loading = true;
      clearTimeout(timer);
      if (showPending) {
        setRead((previous) => ({ url, value: previous.url === url ? previous.value : undefined, pending: true }));
      }
      try {
        const response = await fetch(pinned.current?.nextUrl ?? url, { cache: "no-store", signal });
        if (response.ok) {
          const value: T = await response.json();
          if (!signal.aborted) {
            if (pinUrl) pinned.current = { url, nextUrl: pinUrl(url, value) };
            setRead({ url, value, pending: false });
          }
        } else if (!signal.aborted) {
          if (response.status === 404 || response.status === 409) {
            setRead({ url, error: response.status === 404 ? "missing" : "stale", pending: false });
          } else {
            throw new Error("Disc intake read unavailable");
          }
        }
      } catch {
        if (!signal.aborted) setRead((previous) => ({
          url, value: previous.url === url ? previous.value : undefined, error: "temporary", pending: false,
        }));
      } finally {
        loading = false;
        if (!signal.aborted && intervalMs !== undefined) timer = setTimeout(() => void load(false), intervalMs);
      }
    };

    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) void load(true);
    };
    if (intervalMs !== undefined) window.addEventListener("pageshow", restore);
    void load(true);
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener("pageshow", restore);
    };
  }, [url, revision, intervalMs, pinUrl, enabled, binding]);

  return {
    ...(read.url === url ? read : { pending: true }),
    reload: (options) => setRevision((current) => ({
      count: current.count + 1, refreshHead: options?.refreshHead ?? false,
    })),
  };
}
