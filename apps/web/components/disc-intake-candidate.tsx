"use client";

import type { ResolvedDiscArtwork, DiscIntakeDrive, DiscIntakeOverview } from "@rip-dvd/application";
import type { ArtworkPreference } from "@rip-dvd/data-access";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type RefObject } from "react";

import { watchDiscIntake, type ObservationStatus } from "../lib/disc-intake-observation";
import {
  archiveDetailHref, archiveReviewHref, archiveReviewReturnFocus, discCatalogHref, identificationReturnFocus,
  inspectionHref, inspectionReturnFocus, intakeTargetHref,
} from "../lib/disc-inspection-navigation";
import { formatDuration } from "../lib/display-value";
import { createMutationKey } from "../lib/mutation-key";
import {
  DiscIdentificationDialog, discIdentificationHistoryKey, type DiscIdentificationSaved, type DiscIdentificationTarget,
} from "./disc-identification-dialog";
import { DiscArtworkDialog, type DiscArtworkTarget } from "./disc-artwork-dialog";
import { DiscCatalogLink } from "./disc-catalog-controls";
import { ArchiveJobTimingDisplay } from "./archive-job-timing";
import { ArchiveRecoveryControls } from "./archive-recovery-controls";
import { PreviousDiscs, type PreviousDiscReturn } from "./previous-discs";
import { DiscIntakeActions } from "./disc-intake-actions";
import { TmdbCredits } from "./tmdb-credits";
import styles from "./disc-intake-candidate.module.css";

const selectionKey = "rip-dvd.disc-intake.drive";
const focusKey = "discIntakeFocus";
const previousCursorKey = "discIntakePreviousCursor";

function isWorkflowLinkFocus(key: string) {
  return key.startsWith("cataloging:") || key.startsWith("archive-review:");
}

function rememberedDrive() {
  try { return sessionStorage.getItem(selectionKey) ?? localStorage.getItem(selectionKey); }
  catch { return null; }
}

function rememberDrive(id: string) {
  try {
    sessionStorage.setItem(selectionKey, id);
    localStorage.setItem(selectionKey, id);
  }
  catch { /* URL selection also works when browser storage is unavailable. */ }
}

function artworkWidth(element: HTMLSpanElement) {
  const pixels = Math.ceil(element.getBoundingClientRect().width * window.devicePixelRatio);
  return pixels > 0 ? Math.min(pixels, 2048) : undefined;
}

function DiscArtwork({ discRecordId, subjectRevision, artworkLanguageRevision, title, surfaceRef }: {
  discRecordId: string;
  subjectRevision: number;
  artworkLanguageRevision: number | undefined;
  title: string;
  surfaceRef?: RefObject<HTMLSpanElement | null>;
}) {
  const [artwork, setArtwork] = useState<ResolvedDiscArtwork | null>(null);
  const [width, setWidth] = useState<number | null>(null);
  const localSurface = useRef<HTMLSpanElement>(null);
  const surface = surfaceRef ?? localSurface;
  useLayoutEffect(() => {
    const element = surface.current!;
    let timeout: ReturnType<typeof setTimeout>;
    function measure() {
      const pixels = artworkWidth(element);
      if (pixels !== undefined) setWidth(pixels);
    }
    function scheduleMeasure() {
      clearTimeout(timeout);
      timeout = setTimeout(measure, 120);
    }
    measure();
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(element);
    window.addEventListener("resize", scheduleMeasure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", scheduleMeasure);
      clearTimeout(timeout);
    };
  }, [surface]);

  useEffect(() => {
    if (width === null) return;
    const request = new AbortController();
    const url = `/api/artwork/${encodeURIComponent(discRecordId)}?subjectRevision=${subjectRevision}&width=${width}`;
    void fetch(url, { cache: "no-store", signal: request.signal }).then(async (response) => {
      if (!response.ok) return;
      const result: ResolvedDiscArtwork = await response.json();
      if (!request.signal.aborted && result.schemaVersion === 1 && result.discRecordId === discRecordId &&
          result.subjectRevision === subjectRevision) {
        setArtwork(result);
      }
    }).catch(() => { /* The local disc remains visible. */ });
    return () => request.abort();
  }, [discRecordId, subjectRevision, artworkLanguageRevision, width]);

  const poster = artwork?.poster.state === "available" ? artwork.poster.media : null;
  const logo = poster && artwork?.logo.state === "available" ? artwork.logo.media : null;
  return <span ref={surface} className={styles.discArtwork}>
    <DiscArtworkLayers key={`${poster?.versionId ?? ""}:${logo?.versionId ?? ""}`} title={title} poster={poster} logo={logo} />
  </span>;
}

type ArtworkMedia = Pick<Extract<ResolvedDiscArtwork["poster"], { state: "available" }>["media"], "url">;

function DiscArtworkLayers({ title, poster, logo }: {
  title: string;
  poster: ArtworkMedia | null;
  logo: ArtworkMedia | null;
}) {
  const [loadedPoster, setLoadedPoster] = useState(false);
  const [showLogo, setShowLogo] = useState(false);
  const [posterFailed, setPosterFailed] = useState(false);
  return <>
    {poster && !posterFailed && <img alt="" className={styles.discPoster} src={poster.url} draggable={false}
      onLoad={() => setLoadedPoster(true)} onError={() => { setPosterFailed(true); setLoadedPoster(false); }} />}
    {logo && !posterFailed && <img alt="" className={styles.discLogo} src={logo.url} draggable={false}
      data-visible={loadedPoster && showLogo}
      onLoad={() => setShowLogo(true)} onError={() => setShowLogo(false)} />}
    {!(loadedPoster && logo && showLogo) && <span className={styles.discTitle} data-on-poster={loadedPoster}>{title}</span>}
  </>;
}

function LastOutcomeThumbnail({ url }: { url: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? null : <img alt="" className={styles.lastOutcomeThumbnail} src={url}
    width={40} height={60} onError={() => setFailed(true)} />;
}

function DiscFace({ drive, artworkRefresh, artworkLanguageRevision, savedRevisions, savedArtworkRevisions, artworkSurface }: {
  drive: DiscIntakeDrive;
  artworkRefresh: number;
  artworkLanguageRevision: number | undefined;
  savedRevisions: ReadonlyMap<string, number>;
  savedArtworkRevisions: ReadonlyMap<string, number>;
  artworkSurface?: RefObject<HTMLSpanElement | null>;
}) {
  const { insertion } = drive;
  const { metric, ring, status } = drive.presentation;
  const title = insertion.state === "inserted" ? insertion.identification?.title ?? insertion.label ?? "Unidentified disc" : null;
  const recordId = insertion.state === "inserted" && insertion.discRecord.state === "associated" ? insertion.discRecord.id : null;
  const revision = insertion.state === "inserted" ? insertion.subjectRevision : null;
  const showArtwork = insertion.state === "inserted" && insertion.identification?.subject && recordId &&
    revision != null && revision >= (savedRevisions.get(recordId) ?? 0);
  return (
    <span className={styles.disc} aria-hidden="true" data-tone={status.tone} data-ring={ring}
      data-inserted={insertion.state === "inserted"}
      style={{ "--progress": `${metric?.percent ?? 0}%` } as CSSProperties}>
      <span className={styles.discSurface}>
        {showArtwork && title ? (
          <DiscArtwork key={JSON.stringify([
            insertion.inspection.id, recordId, revision, artworkRefresh, savedArtworkRevisions.get(recordId),
          ])}
            discRecordId={recordId} subjectRevision={revision} artworkLanguageRevision={artworkLanguageRevision}
            title={title} surfaceRef={artworkSurface} />
        ) : title && <span className={styles.discTitle}>{title}</span>}
        <span className={styles.discHub} />
      </span>
    </span>
  );
}

const unavailableLabels = {
  archive_request: "Archive Request unavailable",
  original_disc_archive: "Saved archive association unavailable",
  archive_recovery: "Archive Recovery unavailable",
  checkpoint: "Archive checkpoint unavailable",
};

function DriveObservation({ drive, lastKnown, identificationAction }: {
  drive: DiscIntakeDrive;
  lastKnown: boolean;
  identificationAction: React.ReactNode;
}) {
  const { insertion } = drive;
  const { status, metric, ring, attention } = drive.presentation;
  const secondaryAttention = new Map(attention.filter(({ code }) => code !== status.code)
    .map(({ code, label }) => [code, label]));
  const attentionDetails = secondaryAttention.size > 0 ? (
    <ul className={styles.attentionDetails}>
      {[...secondaryAttention].map(([code, label]) => <li key={code}>{label}</li>)}
    </ul>
  ) : null;
  const job = insertion.state === "inserted" ? insertion.archiveJob : null;
  const archive = insertion.state === "inserted" ? insertion.originalDiscArchive : null;
  const initialJob = archive?.initialJob ?? null;
  const timingJob = job && (job.status !== "completed" || !archive) ? job : initialJob;
  const rate = insertion.state === "inserted" ? insertion.inspection.rateBytesPerSecond : null;
  const metricText = metric?.percent == null ? null : metric.kind === "archiving"
    ? `${metric.percent}% of copy processed` : `Source recovered ${metric.percent === 100 ? "100" : metric.percent.toFixed(1)}%`;
  const eta = insertion.state === "inserted" ? job?.progress?.etaSeconds ?? insertion.inspection.etaSeconds : null;
  return (
    <div className={styles.observation}>
      <p className={styles.primaryStatus} data-tone={status.tone}>
        <span className={styles.statusText} id="disc-intake-selected-status" role="status">
          <span className={styles.dot} aria-hidden="true" />
          {lastKnown && <span className="visually-hidden">Last known. </span>}
          {status.label}
        </span>
        {metricText && <span className={styles.percent}>{metricText}</span>}
      </p>
      {insertion.state === "inserted" && <div className={styles.discIdentity}>
        <h3>{insertion.identification?.title ?? insertion.label ?? "Unidentified disc"}</h3>
        {identificationAction}
        {insertion.identificationLookup?.message &&
          <p className={styles.lookupStatus} role="status">{insertion.identificationLookup.message}</p>}
      </div>}
      <dl className={styles.driveFacts}>
        <div><dt>Configuration</dt><dd>{drive.configuration.enabled ? "Enabled" : "Disabled"}</dd></div>
        <div><dt>Connection</dt><dd>{drive.connection.state === "connected" ? "Connected" : "Disconnected"}</dd></div>
        <div><dt>Insertion</dt><dd>{insertion.state === "inserted" ? "Disc inserted" : insertion.state === "empty" ? "No disc inserted" : "Unknown"}</dd></div>
      </dl>
      {ring !== "unfilled" && (
        <span className="visually-hidden" role="progressbar"
          aria-label={lastKnown ? "Last known " + (metric?.label ?? status.label) : metric?.label ?? status.label}
          aria-describedby="disc-intake-selected-status"
          aria-valuenow={metric?.percent ?? undefined} aria-valuetext={metricText ?? undefined} />
      )}
      {metric?.percent === null && <p className={styles.savedArchive}>
        {metric.kind === "source_recovered" ? "Read completeness unavailable" : "Copy progress unavailable"}
      </p>}
      {archive && status.code !== "archive_saved" && status.code !== "recovery_queued" &&
        <p className={styles.savedArchive}>{archive.publication
          ? archive.publication.status === "published" || archive.publication.status === "cleanup_pending"
            ? "Original Disc Archive published" : "Original Disc Archive staged"
          : "Original Disc Archive saved"}</p>}
      {insertion.state === "inserted" && archive && (
        <details className={styles.archiveDetails}>
          <summary>Saved archive details</summary>
          <dl className={styles.driveFacts}>
            <div><dt>Archive Integrity</dt><dd>{archive.integrity.replaceAll("_", " ")}</dd></div>
            <div><dt>Source-Continuity Risk</dt><dd>{archive.sourceContinuityRisk === null ? "Unavailable" :
              archive.sourceContinuityRisk ? "Recorded" : "No recorded risk"}</dd></div>
            <div><dt>Encoding eligibility</dt><dd>{archive.encodingEligibility.state === "selection_specific" ?
              "Check playback bindings in Archive Review" : archive.encodingEligibility.state}</dd></div>
            {insertion.archiveRecovery && <div><dt>Archive Recovery</dt><dd>{insertion.archiveRecovery.status.replaceAll("_", " ")}</dd></div>}
            {archive.publication && <div><dt>Originals Library publication</dt>
              <dd>{archive.publication.status.replaceAll("_", " ")}{archive.publication.failureCode && ` · ${archive.publication.failureCode}`}</dd>
            </div>}
            {insertion.archiveRecovery?.faultCode && <div><dt>Recovery fault</dt>
              <dd>{insertion.archiveRecovery.faultCode.toLowerCase().replaceAll("_", " ")}</dd></div>}
            {metric?.kind === "source_recovered" && metric.percent !== null &&
              <div><dt>Source sectors unresolved</dt><dd>{metric.unresolvedSectorCount} of {metric.acceptedExtentSectorCount}</dd></div>}
            {insertion.archiveRecovery?.passAttempted && <div><dt>Pass attempted</dt><dd>{insertion.archiveRecovery.passAttempted.percent}%</dd></div>}
          </dl>
          {attentionDetails}
        </details>
      )}
      {!archive && attentionDetails}
      {insertion.state === "inserted" && insertion.archiveRequest?.waiting?.message &&
        <p className={styles.savedArchive}>{insertion.archiveRequest.waiting.message}</p>}
      {insertion.state === "inserted" && insertion.unavailable.filter((kind) => unavailableLabels[kind] !== status.label).map((kind) => (
        <p className={styles.savedArchive} key={kind}>{unavailableLabels[kind]}</p>
      ))}
      {(timingJob || (!lastKnown && (rate !== null || eta !== null))) && (
        <div className={styles.measurements}>
          {timingJob && <ArchiveJobTimingDisplay key={`${timingJob.id}:${timingJob.timing.observedAt}`} timing={timingJob.timing} provisional={lastKnown} />}
          {!lastKnown && rate !== null && <p>Read rate {new Intl.NumberFormat().format(rate)} B/s</p>}
          {!lastKnown && eta !== null && <p>Estimated time remaining {formatDuration(eta)}</p>}
        </div>
      )}
    </div>
  );
}

export function DiscIntakeCandidate() {
  const router = useRouter();
  const [overview, setOverview] = useState<DiscIntakeOverview | null>(null);
  const [artworkRefresh, setArtworkRefresh] = useState(0);
  const [savedArtworkRevisions, setSavedArtworkRevisions] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [savedRevisions, setSavedRevisions] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [counts, setCounts] = useState<DiscIntakeOverview["counts"]>(null);
  const [observationStatus, setObservationStatus] = useState<ObservationStatus>("connecting");
  const [selection, setSelection] = useState<{ explicit: string | null; remembered: string | null } | null>(null);
  const [previousReturn, setPreviousReturn] = useState<PreviousDiscReturn | null>(null);
  const [editor, setEditor] = useState<DiscIdentificationTarget | null>(null);
  const [artworkEditor, setArtworkEditor] = useState<DiscArtworkTarget | null>(null);
  const [identificationStatus, setIdentificationStatus] = useState("");
  const [artworkStatus, setArtworkStatus] = useState("");
  const artworkReturn = useRef<DiscArtworkTarget | null>(null);
  const artworkButton = useRef<HTMLButtonElement>(null);
  const selectedArtworkSurface = useRef<HTMLSpanElement>(null);
  const editing = useRef(false);
  const identificationReturn = useRef<{
    discRecordId: string;
    driveId: string;
    focusedButton?: HTMLElement;
  } | null>(null);
  const identifyButton = useRef<HTMLButtonElement>(null);
  const watcher = useRef<ReturnType<typeof watchDiscIntake> | null>(null);
  const main = useRef<HTMLElement>(null);
  const intakeHeading = useRef<HTMLHeadingElement>(null);
  const selectedHeading = useRef<HTMLHeadingElement>(null);
  const driveStrip = useRef<HTMLDivElement>(null);
  const focusToRestore = useRef<string | null>(null);
  const touchStart = useRef<{ id: number; x: number; y: number } | null>(null);

  useEffect(() => {
    const readLocation = () => {
      if (editing.current) return;
      const url = new URL(window.location.href);
      const fragment = new URLSearchParams(url.hash.slice(1));
      const returnFragment = fragment.get("focus") ? fragment : null;
      const parameters = returnFragment ?? url.searchParams;
      const returnFocus = parameters.get("focus");
      const drive = parameters.get("drive");
      const focus = returnFocus ?? window.history.state?.[focusKey] ?? null;
      const cursor = parameters.get("previousCursor") ?? window.history.state?.[previousCursorKey] ?? undefined;
      const returningToPrevious = focus?.startsWith("previous:");
      setPreviousReturn(returningToPrevious ? { focus, cursor } : null);
      setSelection({ explicit: drive, remembered: rememberedDrive() });
      focusToRestore.current = returningToPrevious ? null : focus;
      if (returnFocus) {
        if (returnFragment) {
          url.hash = "";
          if (drive === null) url.searchParams.delete("drive");
          else url.searchParams.set("drive", drive);
        }
        url.searchParams.delete("focus");
        url.searchParams.delete("previousCursor");
        window.history.replaceState({ ...window.history.state, [focusKey]: returnFocus, [previousCursorKey]: cursor }, "", url);
      }
    };
    readLocation();
    const cancelFocusRestore = () => {
      focusToRestore.current = null;
      setPreviousReturn(null);
    };
    const restoreCachedLocation = (event: PageTransitionEvent) => {
      if (event.persisted) readLocation();
    };
    window.addEventListener("popstate", readLocation);
    window.addEventListener("pageshow", restoreCachedLocation);
    window.addEventListener("pointerdown", cancelFocusRestore, true);
    window.addEventListener("keydown", cancelFocusRestore, true);
    watcher.current = watchDiscIntake({
      onOverview(snapshot) {
        const focused = document.activeElement;
        const focus = focused instanceof HTMLElement ? focused.dataset.intakeFocus : undefined;
        if (focus && (driveStrip.current?.contains(focused) || focus.startsWith("outcome:") || isWorkflowLinkFocus(focus))) {
          focusToRestore.current ??= focus;
        }
        if (focused instanceof HTMLElement && focused === identifyButton.current) {
          const { discRecordId, identificationDriveId: driveId } = focused.dataset;
          if (discRecordId && driveId) identificationReturn.current ??= { discRecordId, driveId, focusedButton: focused };
        }
        setOverview(snapshot);
        if (snapshot.counts) setCounts(snapshot.counts);
      },
      onStatus(status) {
        const focused = document.activeElement;
        if (status !== "current" && focused instanceof HTMLElement && focused.dataset.intakeFocus?.startsWith("outcome:")) {
          (selectedHeading.current ?? intakeHeading.current)?.focus();
        }
        setObservationStatus(status);
      },
    });
    const revisit = (event: PageTransitionEvent) => {
      if (event.persisted) setArtworkRefresh((refresh) => refresh + 1);
    };
    window.addEventListener("pageshow", revisit);
    return () => {
      watcher.current?.dispose();
      window.removeEventListener("pageshow", revisit);
      window.removeEventListener("popstate", readLocation);
      window.removeEventListener("pageshow", restoreCachedLocation);
      window.removeEventListener("pointerdown", cancelFocusRestore, true);
      window.removeEventListener("keydown", cancelFocusRestore, true);
    };
  }, []);

  const drives = overview?.drives ?? [];
  const selected = selection?.explicit !== null && selection?.explicit !== undefined
    ? drives.find((drive) => drive.id === selection.explicit)
    : drives.find((drive) => drive.id === selection?.remembered) ??
      drives.find((drive) => drive.configuration.enabled) ?? drives[0];
  const selectedId = selected?.id;
  const selectedIndex = selected ? drives.indexOf(selected) : -1;
  const lastKnown = overview !== null && observationStatus !== "current";
  const multiple = drives.length > 1;

  function selectDrive(id: string) {
    const url = new URL(window.location.href);
    if (url.searchParams.get("drive") !== id) {
      url.searchParams.set("drive", id);
      window.history.replaceState(window.history.state, "", url);
    }
    rememberDrive(id);
    setSelection({ explicit: id, remembered: id });
  }

  useEffect(() => {
    if (selection === null || !selectedId) return;
    if (selection.explicit === null) selectDrive(selectedId);
    else rememberDrive(selectedId);
  }, [selection, selectedId]);

  useEffect(() => {
    if (!overview || !selection || !focusToRestore.current) return;
    const key = focusToRestore.current;
    const recordReturn = key.startsWith("inspection:") || key.startsWith("archive:") || key.startsWith("outcome:") ||
      key.startsWith("identification:") || isWorkflowLinkFocus(key);
    if (recordReturn && lastKnown) return;
    focusToRestore.current = null;
    const control = Array.from(main.current?.querySelectorAll<HTMLElement>("[data-intake-focus]") ?? [])
      .find((element) => element.dataset.intakeFocus === key);
    if (recordReturn) {
      (control ?? selectedHeading.current ?? intakeHeading.current)?.focus();
    } else if (!document.activeElement || document.activeElement === document.body) {
      control?.focus({ preventScroll: true });
    }
  }, [overview, selection, lastKnown]);

  const driveOrderRevision = overview?.driveOrderRevision;
  useEffect(() => {
    const strip = driveStrip.current;
    if (!strip) return;
    const focused = document.activeElement;
    const chip = focused instanceof HTMLButtonElement && strip.contains(focused)
      ? focused : selectedId ? document.getElementById(`intake-drive-${selectedId}`) : null;
    if (!chip) return;
    const railBounds = strip.getBoundingClientRect();
    const chipBounds = chip.getBoundingClientRect();
    const padding = 5;
    if (chipBounds.left < railBounds.left + padding) {
      strip.scrollLeft += chipBounds.left - railBounds.left - padding;
    } else if (chipBounds.right > railBounds.right - padding) {
      strip.scrollLeft += chipBounds.right - railBounds.right + padding;
    }
  }, [selectedId, selectedIndex, driveOrderRevision]);

  function adjacent(id: string, shift: number) {
    const index = drives.findIndex((drive) => drive.id === id);
    return drives[(index + shift + drives.length) % drives.length]!;
  }

  function handleArrow(event: KeyboardEvent<HTMLElement>) {
    const focusTarget = event.target as HTMLElement;
    if (!multiple || focusTarget === identifyButton.current || focusTarget === artworkButton.current || focusTarget.closest("dialog") ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const focusedChip = focusTarget.closest<HTMLButtonElement>("button[data-drive-id]");
    const from = focusedChip?.dataset.driveId ?? selectedId;
    if (!from) return;
    event.preventDefault();
    const target = adjacent(from, event.key === "ArrowLeft" ? -1 : 1);
    selectDrive(target.id);
    if (focusedChip) document.getElementById(`intake-drive-${target.id}`)?.focus();
  }

  function startSwipe(event: PointerEvent<HTMLDivElement>) {
    if (!multiple || event.pointerType !== "touch" || !event.isPrimary) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    touchStart.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
  }

  function finishSwipe(event: PointerEvent<HTMLDivElement>) {
    const start = touchStart.current;
    if (start?.id !== event.pointerId) return;
    touchStart.current = null;
    const horizontal = event.clientX - start.x;
    const vertical = event.clientY - start.y;
    if (multiple && selectedId && Math.abs(horizontal) >= 45 && Math.abs(horizontal) > Math.abs(vertical) * 1.5) {
      selectDrive(adjacent(selectedId, horizontal < 0 ? 1 : -1).id);
    }
  }

  const inspection = selected?.insertion.state === "empty" ? null : selected?.insertion.inspection;
  const insertion = selected?.insertion.state === "inserted" ? selected.insertion : null;
  const identificationAction = insertion?.identificationAction;
  const actions = selected && "actions" in selected.insertion ? selected.insertion.actions : [];
  const recordId = insertion?.discRecord.state === "associated" ? insertion.discRecord.id : null;
  const artworkTarget = selected && recordId && insertion?.identification && insertion.subjectRevision != null
    ? { discRecordId: recordId, subjectRevision: insertion.subjectRevision, inspectionId: insertion.inspection.id,
        driveId: selected.id, title: insertion.identification.title }
    : null;

  function openIdentification(target: Omit<DiscIdentificationTarget, "historyId">) {
    const historyId = createMutationKey();
    window.history.pushState({ ...window.history.state, [discIdentificationHistoryKey]: historyId }, "");
    editing.current = true;
    setIdentificationStatus("");
    setEditor({ ...target, historyId });
  }

  function dismissIdentification(result: DiscIdentificationSaved | null) {
    identificationReturn.current = result?.openCataloging ? null : editor;
    editing.current = false;
    setEditor(null);
    if (result) {
      const { decision, kind, openCataloging } = result;
      const label = decision.identity?.title ?? editor?.label ?? "the edited disc";
      if (kind === "release-context") {
        setIdentificationStatus(`Release context saved for ${label}.`);
      } else {
        setSavedRevisions((revisions) => new Map(revisions).set(decision.discRecordId, decision.subjectRevision));
        setIdentificationStatus(decision.identity ? `Identification saved for ${label}.` : `Marked ${label} unidentified.`);
      }
      if (openCataloging && editor) {
        rememberFocus(identificationReturnFocus(decision.discRecordId));
        router.push(discCatalogHref(decision.discRecordId, { drive: editor.driveId, from: "identification" }));
      }
    }
    watcher.current?.refresh();
  }

  useLayoutEffect(() => {
    const target = identificationReturn.current;
    if (editor || !target) return;
    identificationReturn.current = null;
    const active = document.activeElement;
    if (target.focusedButton && active !== document.body && active !== target.focusedButton) return;
    const sameRecord = selectedId === target.driveId && recordId === target.discRecordId;
    ((sameRecord ? identifyButton.current : null) ?? selectedHeading.current ?? intakeHeading.current)?.focus();
  }, [editor, overview, selectedId, recordId]);

  function dismissArtwork(saved?: ArtworkPreference) {
    artworkReturn.current = artworkEditor;
    setArtworkEditor(null);
    if (!saved) return;
    setSavedArtworkRevisions((revisions) => new Map(revisions).set(saved.discRecordId, saved.artworkRevision));
    setArtworkStatus(`Artwork saved for ${artworkEditor?.title ?? "the edited disc"}.`);
  }

  useLayoutEffect(() => {
    const target = artworkReturn.current;
    if (artworkEditor || !target) return;
    artworkReturn.current = null;
    const sameSubject = selectedId === target.driveId && recordId === target.discRecordId &&
      insertion?.subjectRevision === target.subjectRevision;
    const control = sameSubject ? artworkButton.current : null;
    (control ?? selectedHeading.current ?? intakeHeading.current)?.focus();
  }, [artworkEditor, selectedId, recordId, insertion?.subjectRevision]);

  function editorDriveMessage(target: DiscIdentificationTarget | DiscArtworkTarget) {
    const current = drives.find(({ id }) => id === target.driveId)?.insertion;
    if (lastKnown || !current || current.state === "unknown") {
      return "Current drive contents are unavailable. This editor stays on the original Disc Record.";
    }
    if (current.state === "empty") return "Disc removed. You can still save on the original Disc Record.";
    if (current.inspection.id !== target.inspectionId &&
        (current.discRecord.state !== "associated" || current.discRecord.id !== target.discRecordId)) {
      return "Another disc is in the drive. You are editing the original Disc Record.";
    }
    return "";
  }

  function rememberFocus(key: string, cursor?: string) {
    window.history.replaceState({ ...window.history.state, [focusKey]: key, [previousCursorKey]: cursor }, "");
  }

  const lastOutcome = !lastKnown && selected && "lastOutcome" in selected ? selected.lastOutcome : null;
  const outcomeFocus = lastOutcome ? `outcome:${lastOutcome.target.kind}:${lastOutcome.target.id}` : null;
  const request = insertion?.archiveRequest;
  const archive = insertion?.originalDiscArchive;
  const reviewFocus = archive ? archiveReviewReturnFocus(archive.id) : null;
  const recoveryControls = insertion?.archiveRecovery?.controls;

  const previous = multiple && selected ? adjacent(selected.id, -1) : null;
  const next = multiple && selected ? adjacent(selected.id, 1) : null;
  const unavailableTarget = overview && selection?.explicit != null && !selected;
  const artworkProps = { artworkRefresh, artworkLanguageRevision: overview?.artworkLanguageRevision, savedRevisions, savedArtworkRevisions };

  return (<>
    <main ref={main} className={styles.intake} onFocus={(event) => {
      const { intakeFocus, previousCursor } = (event.target as HTMLElement).dataset;
      if (intakeFocus) rememberFocus(intakeFocus, previousCursor);
    }}>
      <header className={styles.header}>
        <div>
          <h1 ref={intakeHeading} tabIndex={-1}>Disc intake</h1>
          <Link href="/discs/activity">Archive activity</Link>
        </div>
        <div className={styles.tools}>
          <p id="disc-intake-observation-status" role="status" aria-atomic="true">
            {lastKnown && <strong>Last known. </strong>}
            {observationStatus === "current" ? "Current observations" : observationStatus === "unavailable"
              ? "Connection unavailable" : "Waiting for observations"}
          </p>
          <button type="button" data-intake-focus="refresh" onClick={() => {
            setArtworkRefresh((refresh) => refresh + 1);
            watcher.current?.refresh();
          }}>
            {observationStatus === "unavailable" ? "Retry connection" : "Refresh"}
          </button>
        </div>
      </header>

      <p className={identificationStatus ? styles.identificationStatus : "visually-hidden"} role="status">{identificationStatus}</p>
      <p className={artworkStatus ? styles.identificationStatus : "visually-hidden"} role="status">{artworkStatus}</p>

      {overview && <p className={styles.counts} role="status" aria-label="Disc intake totals" aria-atomic="true">
        {counts ? <>
          {(lastKnown || overview.counts === null) && <strong>Last known. </strong>}
          {counts.active} active · {counts.saved} saved · {counts.needAttention} need attention
        </> : "Totals unavailable"}
      </p>}

      {drives.length > 0 && (
        <div ref={driveStrip} className={styles.driveStrip} role="group" aria-label="Choose an Optical Drive"
          aria-describedby="disc-intake-observation-status" onKeyDown={handleArrow}>
          {drives.map((drive) => {
            const { status } = drive.presentation;
            return (
              <button id={`intake-drive-${drive.id}`} data-drive-id={drive.id} data-intake-focus={`drive-${drive.id}`}
                className={styles.driveChip} key={drive.id} type="button" onClick={() => selectDrive(drive.id)}
                aria-pressed={selectedId === drive.id} data-tone={status.tone}>
                <span className={styles.dot} aria-hidden="true" />
                <span><strong>{drive.name}</strong><span className={styles.chipStatus}>{status.label}</span></span>
              </button>
            );
          })}
        </div>
      )}

      {unavailableTarget ? (
        <p className={styles.message} role="status">
          {lastKnown ? "The selected Optical Drive has no retained observation." : "The selected Optical Drive is unavailable."}
          {drives.length > 0 && " Choose a registered drive above."}
        </p>
      ) : overview && drives.length === 0 ? <p className={styles.message}>No Optical Drives registered.</p> : null}

      {selected && (
        <section className={styles.carousel} aria-roledescription="carousel" aria-label="Optical Drives"
          data-last-known={lastKnown} tabIndex={0} data-intake-focus="carousel" onKeyDown={handleArrow}>
          <div className={styles.selectedDrive}>
            <h2 ref={selectedHeading} tabIndex={-1}>{selected.name}</h2>
            {selected.hardwareName && <p>{selected.hardwareName}</p>}
          </div>
          <div className={styles.scene}>
            {previous && <button type="button" className={styles.arrow} data-intake-focus="previous"
              aria-label="Previous Optical Drive" onClick={() => selectDrive(previous.id)}>‹</button>}
            {previous && previous.id !== next?.id && (
              <button type="button" className={styles.neighbor} data-intake-focus="left-neighbor"
                aria-label={`Show ${previous.name}`} onClick={() => selectDrive(previous.id)}><DiscFace drive={previous} {...artworkProps} /></button>
            )}
            <div className={styles.swipeArea} onPointerDown={startSwipe} onPointerUp={finishSwipe}
              onPointerCancel={() => { touchStart.current = null; }}>
              <DiscFace drive={selected} {...artworkProps} artworkSurface={selectedArtworkSurface} />
            </div>
            {next && <button type="button" className={styles.neighbor} data-intake-focus="right-neighbor"
              aria-label={`Show ${next.name}`} onClick={() => selectDrive(next.id)}><DiscFace drive={next} {...artworkProps} /></button>}
            {next && <button type="button" className={styles.arrow} data-intake-focus="next"
              aria-label="Next Optical Drive" onClick={() => selectDrive(next.id)}>›</button>}
          </div>
          <DriveObservation drive={selected} lastKnown={lastKnown} identificationAction={
            identificationAction && insertion && <><button key={identificationAction.discRecordId} ref={identifyButton} type="button"
              data-disc-record-id={identificationAction.discRecordId} data-identification-drive-id={selected.id}
              data-intake-focus={identificationReturnFocus(identificationAction.discRecordId)}
              onClick={() => openIdentification({
                discRecordId: identificationAction.discRecordId, inspectionId: insertion.inspection.id, driveId: selected.id, label: insertion.label,
              })}>
              {identificationAction.action === "edit" ? "Edit identification" : "Identify disc"}
            </button>
            {artworkTarget && <button ref={artworkButton} type="button"
              key={`${artworkTarget.discRecordId}:${artworkTarget.subjectRevision}`}
              onClick={() => {
                setArtworkStatus("");
                const surface = selectedArtworkSurface.current;
                setArtworkEditor({ ...artworkTarget, width: surface ? artworkWidth(surface) : undefined });
              }}>Change artwork</button>}
            </>
          } />
          <DiscIntakeActions actions={actions} scope="carousel" driveId={selected.id}
            label={insertion?.identification?.title ?? insertion?.label ?? null} lastKnown={lastKnown}
            rememberFocus={rememberFocus} refresh={() => watcher.current?.refresh()}
            focusFallback={() => selectedHeading.current ?? intakeHeading.current} />
          <ArchiveRecoveryControls
            target={archive && recoveryControls ? {
              controls: recoveryControls,
              label: insertion?.identification?.title ?? insertion?.label ?? "Unlabelled disc",
              href: archiveDetailHref("original-disc-archives", archive.id, { driveId: selected.id }),
            } : null}
            lastKnown={lastKnown}
            focusFallback={selectedHeading}
            refresh={() => watcher.current?.refresh()}
          />
          {inspection && (
            <div className={styles.inspectionLinks}>
              <DiscCatalogLink key={insertion?.cataloging?.discRecordId} cataloging={insertion?.cataloging}
                driveId={selected.id} rememberFocus={rememberFocus} />
              <Link href={inspectionHref(inspection.id, { driveId: selected.id })}
                onNavigate={() => rememberFocus(inspectionReturnFocus(inspection.id))}
                data-intake-focus={inspectionReturnFocus(inspection.id)}>View details</Link>
            </div>
          )}
          {(request || archive) && <div className={styles.inspectionLinks}>
            {request && <Link href={archiveDetailHref("archive-requests", request.id, { driveId: selected.id })}
              onNavigate={() => rememberFocus(`archive:${request.id}`)} data-intake-focus={`archive:${request.id}`}>View Archive Request</Link>}
            {archive && <Link href={archiveDetailHref("original-disc-archives", archive.id, { driveId: selected.id })}
              onNavigate={() => rememberFocus(`archive:${archive.id}`)} data-intake-focus={`archive:${archive.id}`}>View Original Disc Archive</Link>}
            {archive && reviewFocus && <Link key={archive.id} href={archiveReviewHref(archive.id, { driveId: selected.id, fromIntake: true })}
              onNavigate={() => rememberFocus(reviewFocus)} data-intake-focus={reviewFocus}>Review archive</Link>}
          </div>}
          {lastOutcome && outcomeFocus && (
            <section className={styles.lastOutcome} aria-labelledby="disc-intake-last-outcome">
              <div className={styles.lastOutcomeSummary}>
                {lastOutcome.artwork && <LastOutcomeThumbnail
                  key={JSON.stringify([selected.id, outcomeFocus, lastOutcome.attemptId, lastOutcome.artwork.versionId, artworkRefresh])}
                  url={lastOutcome.artwork.url} />}
                <div>
                  <h3 id="disc-intake-last-outcome">Last outcome</h3>
                  <p><strong>{lastOutcome.label}</strong> · {lastOutcome.status}</p>
                  <time dateTime={lastOutcome.completedAt}>{new Date(lastOutcome.completedAt).toLocaleString()}</time>
                </div>
              </div>
              <Link href={intakeTargetHref(lastOutcome.target, {
                driveId: selected.id, focus: outcomeFocus,
                attemptId: lastOutcome.target.kind === "original-disc-archives" ? undefined : lastOutcome.attemptId ?? undefined,
              })}
                onNavigate={() => rememberFocus(outcomeFocus)} data-intake-focus={outcomeFocus}>View details</Link>
            </section>
          )}
        </section>
      )}
      {overview?.previousDiscs && <PreviousDiscs summary={overview.previousDiscs} lastKnown={lastKnown}
        driveId={selectedId} returnTo={previousReturn} onReturn={() => setPreviousReturn(null)}
        intakeHeading={intakeHeading} rememberFocus={rememberFocus} />}
      <TmdbCredits id="disc-intake-credits" className={styles.credits} />
    </main>
    {editor && <DiscIdentificationDialog target={editor} driveMessage={editorDriveMessage(editor)}
      offerCataloging onDismiss={dismissIdentification} />}
    {artworkEditor && <DiscArtworkDialog target={artworkEditor} driveMessage={editorDriveMessage(artworkEditor)} onDismiss={dismissArtwork} />}
  </>);
}
