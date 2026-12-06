"use client";

import type { DiscIdentificationPreview } from "@rip-dvd/application";
import { useEffect, useRef, useState } from "react";

import styles from "./disc-identification-dialog.module.css";

export function DiscIdentificationPoster({ url, discRecordId, queryId, handle }: {
  url: string;
  discRecordId: string;
  queryId: string;
  handle: string | null;
}) {
  const frame = useRef<HTMLSpanElement>(null);
  const [image, setImage] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!handle || !frame.current) return;
    const controller = new AbortController();
    const parameters = new URLSearchParams({ queryId, preview: handle });
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      observer.disconnect();
      void load();
    });
    observer.observe(frame.current);

    async function load() {
      try {
        const response = await fetch(`${url}?${parameters}`, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(17_000)]),
        });
        if (!response.ok) return;
        const preview: DiscIdentificationPreview = await response.json();
        if (!controller.signal.aborted && preview.state === "available" && preview.discRecordId === discRecordId &&
            preview.queryId === queryId && preview.handle === handle) {
          setImage(preview.media.url);
        }
      } catch {
        // The reserved frame continues to show the local placeholder.
      }
    }

    return () => {
      observer.disconnect();
      controller.abort();
    };
  }, [url, discRecordId, queryId, handle]);

  return <span ref={frame} aria-hidden="true" className={styles.posterFrame} data-poster={loaded ? "available" : "placeholder"}>
    {image && <img alt="" src={image} decoding="async" className={styles.poster} hidden={!loaded}
      onLoad={() => setLoaded(true)} onError={() => { setLoaded(false); setImage(null); }} />}
  </span>;
}
