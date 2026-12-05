"use client";

import type {
  DiscIdentificationCandidate,
  DiscIdentificationSearch,
  DiscIdentificationSearchResults,
} from "@rip-dvd/application";
import { useEffect, useRef, useState } from "react";

import styles from "./disc-identification-dialog.module.css";

type Source = "local" | "provider";
type Outcome = DiscIdentificationSearchResults | { state: "idle" | "searching" };

function statusMessage(source: Source, state: Outcome["state"]) {
  const local = source === "local";
  switch (state) {
    case "searching": return local ? "Searching local Catalog…" : "Searching TMDB…";
    case "no_results": return local ? "No local matches." : "No TMDB matches.";
    case "failed": return local ? "Local search is unavailable." : "TMDB search failed.";
    case "unconfigured": return "TMDB is not configured.";
    default: return "";
  }
}

function candidateKey({ subject }: DiscIdentificationCandidate) {
  return `${subject.source}:${subject.kind}:${subject.id}`;
}

export function DiscIdentificationSearchFields({ url, query, onQueryChange, selected, choose, disabled }: {
  url: string;
  query: string;
  onQueryChange(value: string): void;
  selected: DiscIdentificationCandidate | null;
  choose(candidate: DiscIdentificationCandidate): void;
  disabled: boolean;
}) {
  const [local, setLocal] = useState<Outcome>({ state: "idle" });
  const [provider, setProvider] = useState<Outcome>({ state: "idle" });
  const [retrying, setRetrying] = useState(false);
  const active = useRef<{ query: string; controller: AbortController } | null>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  useEffect(() => () => active.current?.controller.abort(), []);

  async function search(source: Source, search: NonNullable<typeof active.current>) {
    const update = source === "local" ? setLocal : setProvider;
    update({ state: "searching" });
    try {
      const parameters = new URLSearchParams({ query: search.query, source });
      const response = await fetch(`${url}?${parameters}`, {
        signal: AbortSignal.any([search.controller.signal, AbortSignal.timeout(8_000)]),
      });
      if (!response.ok) throw new Error("Search unavailable");
      const result: DiscIdentificationSearch = await response.json();
      if (active.current === search) {
        if (source === "provider" && result.provider.state !== "failed" && document.activeElement === retryButton.current) {
          titleInput.current?.focus();
        }
        update(result[source]);
      }
    } catch {
      if (active.current === search && !search.controller.signal.aborted) update({ state: "failed", candidates: [] });
    }
  }

  return <>
    <form className={styles.searchForm} onSubmit={(event) => {
      event.preventDefault();
      if (disabled || !query.trim()) return;
      active.current?.controller.abort();
      const request = { query: query.trim(), controller: new AbortController() };
      active.current = request;
      setRetrying(false);
      void search("local", request);
      void search("provider", request);
    }}>
      <label className={styles.searchLabel}>Title search
        <input ref={titleInput} type="search" value={query} maxLength={256} required disabled={disabled}
          onChange={(event) => {
            active.current?.controller.abort();
            active.current = null;
            setLocal({ state: "idle" });
            setProvider({ state: "idle" });
            setRetrying(false);
            onQueryChange(event.target.value);
          }} />
      </label>
      <button type="submit" disabled={disabled || !query.trim()}>Search</button>
    </form>
    {(["local", "provider"] as const).map((source) => {
      const outcome = source === "local" ? local : provider;
      if (outcome.state === "idle") return null;
      const candidates = "candidates" in outcome ? outcome.candidates : [];
      return <fieldset key={source} className={styles.results} disabled={disabled}>
        <legend>{source === "local" ? "Local Catalog" : "TMDB"}</legend>
        <p className={styles.searchStatus} role="status">{statusMessage(source, outcome.state)}</p>
        {candidates.map((candidate) => {
          const key = candidateKey(candidate);
          return <label key={key} className={styles.candidate}>
            <input type="radio" name="identification-candidate" checked={selected !== null && candidateKey(selected) === key}
              onChange={() => choose(candidate)} />
            <span>
              <strong>{candidate.title}</strong>
              <small>{candidate.subject.kind === "movie" ? "Movie" : "TV Show"}{candidate.year !== null && ` · ${candidate.year}`}</small>
              {candidate.titleVariant && <small>{candidate.titleVariant}</small>}
            </span>
          </label>;
        })}
        {source === "provider" && (outcome.state === "failed" || (retrying && outcome.state === "searching")) &&
          <button ref={retryButton} type="button" aria-disabled={outcome.state === "searching"} onClick={() => {
            if (outcome.state === "failed" && active.current) {
              setRetrying(true);
              void search("provider", active.current);
            }
          }}>Retry search</button>}
      </fieldset>;
    })}
  </>;
}
