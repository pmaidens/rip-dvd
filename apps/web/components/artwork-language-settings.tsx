"use client";

import type { ArtworkLanguageSetting } from "@rip-dvd/data-access";
import { useEffect, useState } from "react";

import { createMutationKey } from "../lib/mutation-key";

const endpoint = "/api/artwork-language";

type LanguageWrite = { mutationKey: string; expectedRevision: number; language: string };

async function readSetting(signal?: AbortSignal): Promise<ArtworkLanguageSetting> {
  const response = await fetch(endpoint, { cache: "no-store", signal });
  if (!response.ok) throw new Error("Artwork language is unavailable.");
  return response.json();
}

export function ArtworkLanguageSettings({ languages }: { languages: { code: string; name: string }[] }) {
  const [saved, setSaved] = useState<ArtworkLanguageSetting | null>(null);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState<LanguageWrite | null>(null);
  const [saving, setSaving] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    void readSetting(controller.signal).then((current) => {
      if (controller.signal.aborted) return;
      setSaved(current);
      setDraft(current.language);
    }).catch(() => {
      if (!controller.signal.aborted) setProblem("Artwork language is unavailable.");
    });
    return () => controller.abort();
  }, [loadAttempt]);

  async function save() {
    if (!saved || saving) return;
    const write = pending ?? { mutationKey: createMutationKey(), expectedRevision: saved.revision, language: draft };
    setPending(write);
    setSaving(true);
    setProblem("");
    setMessage("Saving Artwork language…");
    try {
      const response = await fetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(write),
      });
      if (response.status >= 500) throw new Error("Save could not be confirmed.");
      if (!response.ok) {
        const { error } = await response.json() as { error?: { message?: string; current?: ArtworkLanguageSetting } };
        if (error?.current) setSaved(error.current);
        setPending(null);
        setMessage("");
        setProblem(error?.message ?? "Artwork language could not be saved.");
        return;
      }
      // A receipt can predate another client's save.
      const current = await readSetting();
      setSaved(current);
      setDraft(current.language);
      setPending(null);
      setMessage(current.revision === write.expectedRevision + 1 ? "Artwork language saved." : "Artwork language refreshed.");
    } catch {
      setMessage("");
      setProblem("The save could not be confirmed. Retry the same save.");
    } finally {
      setSaving(false);
    }
  }

  return <section id="artwork-language" aria-labelledby="artwork-language-heading">
    <h2 id="artwork-language-heading">Artwork language</h2>
    <p id="artwork-language-description">Preferred language for automatic posters and logos across this installation.</p>
    <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <label htmlFor="artwork-language-select">Preferred language</label>
      <select id="artwork-language-select" aria-describedby="artwork-language-description"
        value={draft} disabled={!saved || pending !== null} onChange={(event) => {
          setDraft(event.target.value);
          setMessage("");
          setProblem("");
        }}>
        {!saved && <option value="">Select language</option>}
        {languages.map(({ code, name }) => <option key={code} value={code}>{name}</option>)}
      </select>
      <button type="submit" disabled={!saved || saving || (!pending && draft === saved.language)}>
        {pending && !saving ? "Retry save" : "Save Artwork language"}
      </button>
    </form>
    {saved && <p>Saved language: {languages.find(({ code }) => code === saved.language)?.name ?? saved.language}</p>}
    {!saved && !problem && <p>Loading Artwork language…</p>}
    {message && <p role="status">{message}</p>}
    {problem && <p role="alert">{problem}</p>}
    {problem && !saved && <button type="button" onClick={() => {
      setProblem("");
      setLoadAttempt((attempt) => attempt + 1);
    }}>Try again</button>}
  </section>;
}
